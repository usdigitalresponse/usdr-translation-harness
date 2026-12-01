const { google } = require("googleapis");
const { StatusCodes } = require("http-status-codes");
const { DOCS_API_VERSION, DRIVE_API_VERSION, stripExtension } = require("./loaders");
const { isTemporaryGoogleError } = require("./errors");

const DOC_PROPERTY_KEY = "usdr_translation_review";
const HEADER_BG = { red: 0.93, green: 0.93, blue: 0.93 };
const BODY_FONT = "Arial";
const HEADER_FONT_SIZE_PT = 10;
const BODY_FONT_SIZE_PT = 10;
const TITLE_FONT_SIZE_PT = 16;
const TABLE_COLUMNS = 3;
const BLOCK_ID_COLUMN_WIDTH_PT = 50;
const TEXT_COLUMN_WIDTH_PT = 209;
const COL_BLOCK_ID = 0;
const COL_ORIGINAL = 1;
const COL_TRANSLATED = 2;
const HEADER_LABEL_BLOCK_ID = "Block";
const HEADER_LABEL_ORIGINAL = "Original Text (English)";
const HEADER_LABEL_TRANSLATED = "Translated Text (Spanish)";
const EMPTY_TRANSLATION_TEMPLATE = "No translatable content was returned by {provider}/{model}.";
const BODY_START_INDEX = 1;
// Drive's answer for an output folder that's missing or not shared with the
// service account (403 also covers rate limits: those aren't a fallback)
const FOLDER_UNUSABLE_STATUSES = new Set([StatusCodes.NOT_FOUND, StatusCodes.FORBIDDEN]);
// Notes for reviewers, shown above the table (never in it: the add-on and
// Capture Feedback read the table)
const SIZE_CATEGORY_YELLOW = "yellow";
const SIZE_NOTE_TEMPLATE = "This document is larger than the pilot is designed for ({details}). " +
  "Review the translation with extra care.";
const FIT_NOTE_PREFIX = "This may not be the kind of document this translation setup is designed for: ";

/**
 * Create a Google Doc with a side-by-side translation table and store
 * metadata as a document property so the editor add-on can find it.
 *
 * Table layout (one content row per extraction block):
 *
 *   | Block | Original Text (English) | Translated Text (Spanish) |
 *   |-------|-------------------------|---------------------------|
 *   | b01   | block b01 original      | block b01 translation     |
 *   | b02   | block b02 original      | block b02 translation     |
 *   | ...   | ...                     | ...                       |
 *
 * Returns the created document's file ID.
 */
async function createTranslationDoc({
  translationJson,
  translationFileId,
  sourceFileName,
  provider,
  model,
  stagingFolderId,
  outputFolderId,
  fallbackFolderId,
}) {
  const auth = new google.auth.GoogleAuth({
    scopes: [
      "https://www.googleapis.com/auth/documents",
      "https://www.googleapis.com/auth/drive",
    ],
  });

  const docs = google.docs({ version: DOCS_API_VERSION, auth });
  const drive = google.drive({ version: DRIVE_API_VERSION, auth });

  const blocks = translationJson.blocks || [];
  const baseName = stripExtension(sourceFileName);
  const docTitle = `${baseName} — ${provider}/${model} — Spanish Translation`;

  // Create an empty Google Doc in the staging folder via Drive API.
  // Service accounts can't use docs.documents.create (no personal Drive),
  // but can create files directly on a Shared Drive.
  const parents = stagingFolderId ? [stagingFolderId] : [];
  const { data: created } = await drive.files.create({
    requestBody: {
      name: docTitle,
      mimeType: "application/vnd.google-apps.document",
      parents,
    },
    fields: "id",
    supportsAllDrives: true,
  });
  const documentId = created.id;

  try {
    if (!blocks.length) {
      const emptyMessage = EMPTY_TRANSLATION_TEMPLATE
        .replace("{provider}", provider)
        .replace("{model}", model);
      await docs.documents.batchUpdate({
        documentId,
        requestBody: {
          requests: [
            { insertText: { text: docTitle + "\n" + emptyMessage, location: { index: BODY_START_INDEX } } },
          ],
        },
      });
      await setDocumentProperty(drive, documentId, translationFileId);
      if (outputFolderId) {
        await moveToOutputFolder(drive, documentId, outputFolderId, fallbackFolderId);
      }
      return documentId;
    }

    await insertStructure(docs, documentId, docTitle, blocks.length + 1, reviewNotes(translationJson));

    // The Docs API uses character-offset indices for all operations. When we
    // insert a table in Phase 1, the API assigns indices to every cell, but
    // we can't predict those indices ahead of time — they depend on internal
    // structural elements the API adds (row/cell/paragraph markers). So we
    // have to read the doc back after Phase 1 to discover the real indices,
    // then use them to insert text and format cells.
    await populateAndFormat(docs, documentId, blocks);

    // Value is just the translation file ID — the add-on fetches full
    // metadata from that file when needed.
    await setDocumentProperty(drive, documentId, translationFileId);

    // Move from staging to output folder last so the doc isn't visible
    // to translators until fully built
    if (outputFolderId) {
      await moveToOutputFolder(drive, documentId, outputFolderId, fallbackFolderId);
    }
  } catch (err) {
    console.error(`Doc creation failed, leaving ${documentId} in staging folder:`, err.message);
    throw err;
  }

  return documentId;
}

/**
 * Notes for the reviewer, shown above the table: the pilot size note (when
 * Extract sized the document yellow) and the model's document-fit note (when
 * it judged the document not to be the kind its prompt is written for).
 *
 * @param {Object} translationJson - with optional size ({category, pages,
 *   pagesEstimated, blocks}) and metadata.document_fit ({matches, note})
 * @returns {string[]} one paragraph per note; empty if none apply
 */
function reviewNotes(translationJson) {
  const notes = [];
  const size = translationJson.size || {};
  if (size.category === SIZE_CATEGORY_YELLOW) {
    const details = [];
    if (size.pages) details.push(`${size.pagesEstimated ? "about " : ""}${size.pages} page${size.pages === 1 ? "" : "s"}`);
    if (size.blocks) details.push(`${size.blocks} separate pieces of text`);
    notes.push(SIZE_NOTE_TEMPLATE.replace("{details}", details.join(", ")));
  }
  const fit = (translationJson.metadata || {}).document_fit;
  if (fit && fit.matches === false) {
    const note = (fit.note || "").trim();
    notes.push(FIT_NOTE_PREFIX + (note || "the model flagged it as a poor fit."));
  }
  return notes;
}

/**
 * Requests for Phase 1: the title heading, any reviewer notes (normal
 * paragraphs, italic), then an empty table.
 */
function structureRequests(title, tableRows, notes = []) {
  const requests = [];
  let cursor = BODY_START_INDEX;

  // Title text, then the notes as their own paragraphs
  const notesText = notes.map((n) => n + "\n").join("");
  requests.push({
    insertText: { text: title + "\n" + notesText, location: { index: cursor } },
  });
  const titleEnd = cursor + title.length;
  requests.push({
    updateParagraphStyle: {
      range: { startIndex: cursor, endIndex: titleEnd },
      paragraphStyle: { namedStyleType: "HEADING_1" },
      fields: "namedStyleType",
    },
  });
  requests.push({
    updateTextStyle: {
      range: { startIndex: cursor, endIndex: titleEnd },
      textStyle: {
        fontSize: { magnitude: TITLE_FONT_SIZE_PT, unit: "PT" },
        weightedFontFamily: { fontFamily: BODY_FONT },
      },
      fields: "fontSize,weightedFontFamily",
    },
  });

  if (notesText) {
    const notesStart = titleEnd + 1;
    const notesEnd = notesStart + notesText.length - 1;  // up to the last note's newline
    requests.push({
      updateParagraphStyle: {
        range: { startIndex: notesStart, endIndex: notesEnd },
        paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
        fields: "namedStyleType",
      },
    });
    requests.push({
      updateTextStyle: {
        range: { startIndex: notesStart, endIndex: notesEnd },
        textStyle: {
          italic: true,
          fontSize: { magnitude: BODY_FONT_SIZE_PT, unit: "PT" },
          weightedFontFamily: { fontFamily: BODY_FONT },
        },
        fields: "italic,fontSize,weightedFontFamily",
      },
    });
  }

  // Table — inserted after the title and notes
  cursor = titleEnd + 1 + notesText.length;
  requests.push({
    insertTable: {
      rows: tableRows,
      columns: TABLE_COLUMNS,
      location: { index: cursor },
    },
  });
  return requests;
}

/**
 * Phase 1: Insert the title heading, any reviewer notes, and an empty table.
 */
async function insertStructure(docs, documentId, title, tableRows, notes = []) {
  const requests = structureRequests(title, tableRows, notes);
  await docs.documents.batchUpdate({
    documentId,
    requestBody: { requests },
  });
}

/**
 * Phase 2: Read the doc structure, populate cells, then format.
 *
 * This runs as two sequential batchUpdate calls:
 *   2a. Insert text into cells (reverse order so indices stay valid)
 *   2b. Re-read the doc, then apply formatting with updated indices
 */
async function populateAndFormat(docs, documentId, blocks) {
  // 2a — Insert cell text
  const { data: doc } = await docs.documents.get({ documentId });
  const tableElement = findFirstTable(doc.body.content);
  if (!tableElement) {
    throw new Error("Table not found in document after creation");
  }

  const cellIndices = getCellIndices(tableElement);
  const insertRequests = [];

  // Insert in reverse row order, right-to-left within each row,
  // so earlier insertions don't shift later insertion points.
  for (let row = blocks.length; row >= 0; row--) {
    const isHeader = row === 0;
    const headers = [HEADER_LABEL_BLOCK_ID, HEADER_LABEL_ORIGINAL, HEADER_LABEL_TRANSLATED];

    for (let col = TABLE_COLUMNS - 1; col >= 0; col--) {
      let text;
      if (isHeader) {
        text = headers[col];
      } else {
        const block = blocks[row - 1];
        if (col === COL_BLOCK_ID) text = block.id || "";
        else if (col === COL_ORIGINAL) text = block.original_text || "";
        else text = block.translated_text || "";
      }

      if (text) {
        insertRequests.push({
          insertText: {
            text,
            location: { index: cellIndices[row][col].start },
          },
        });
      }
    }
  }

  if (insertRequests.length) {
    await docs.documents.batchUpdate({
      documentId,
      requestBody: { requests: insertRequests },
    });
  }

  // 2b — Format with post-insertion indices
  const { data: updatedDoc } = await docs.documents.get({ documentId });
  const updatedTable = findFirstTable(updatedDoc.body.content);
  if (!updatedTable) {
    throw new Error("Table not found in document after text insertion");
  }
  const updatedCells = getCellIndices(updatedTable);

  const formatRequests = [];

  // Header row text formatting
  for (let col = 0; col < TABLE_COLUMNS; col++) {
    const { start, end } = updatedCells[0][col];
    if (end > start) {
      formatRequests.push({
        updateTextStyle: {
          range: { startIndex: start, endIndex: end - 1 },
          textStyle: {
            bold: true,
            fontSize: { magnitude: HEADER_FONT_SIZE_PT, unit: "PT" },
            weightedFontFamily: { fontFamily: BODY_FONT },
          },
          fields: "bold,fontSize,weightedFontFamily",
        },
      });
    }
  }

  // Body cell text formatting
  for (let row = 1; row < updatedCells.length; row++) {
    for (let col = 0; col < TABLE_COLUMNS; col++) {
      const { start, end } = updatedCells[row][col];
      if (end > start) {
        formatRequests.push({
          updateTextStyle: {
            range: { startIndex: start, endIndex: end - 1 },
            textStyle: {
              fontSize: { magnitude: BODY_FONT_SIZE_PT, unit: "PT" },
              weightedFontFamily: { fontFamily: BODY_FONT },
            },
            fields: "fontSize,weightedFontFamily",
          },
        });
      }
    }
  }

  // Header row background color
  const tableStart = updatedTable.startIndex;
  formatRequests.push({
    updateTableCellStyle: {
      tableRange: {
        tableCellLocation: {
          tableStartLocation: { index: tableStart },
          rowIndex: 0,
          columnIndex: 0,
        },
        rowSpan: 1,
        columnSpan: TABLE_COLUMNS,
      },
      tableCellStyle: {
        backgroundColor: { color: { rgbColor: HEADER_BG } },
      },
      fields: "backgroundColor",
    },
  });

  // Column widths: narrow block ID, equal text columns
  const columnWidths = [BLOCK_ID_COLUMN_WIDTH_PT, TEXT_COLUMN_WIDTH_PT, TEXT_COLUMN_WIDTH_PT];
  for (let col = 0; col < TABLE_COLUMNS; col++) {
    formatRequests.push({
      updateTableColumnProperties: {
        tableStartLocation: { index: tableStart },
        columnIndices: [col],
        tableColumnProperties: {
          widthType: "FIXED_WIDTH",
          width: { magnitude: columnWidths[col], unit: "PT" },
        },
        fields: "widthType,width",
      },
    });
  }

  if (formatRequests.length) {
    await docs.documents.batchUpdate({
      documentId,
      requestBody: { requests: formatRequests },
    });
  }
}

/**
 * Find the first table element in a document's body content.
 */
function findFirstTable(content) {
  for (const element of content) {
    if (element.table) return element;
  }
  return null;
}

/**
 * Extract cell text ranges from a table element.
 * Returns cellIndices[row][col] = { start, end }: start is where text goes in
 * the cell; end is the end of the cell's last paragraph, so a cell whose text
 * has line breaks (several paragraphs) is formatted in full, not just its
 * first line.
 */
function getCellIndices(tableElement) {
  const table = tableElement.table;
  const indices = [];

  for (const row of table.tableRows) {
    const rowIndices = [];
    for (const cell of row.tableCells) {
      const first = cell.content[0]?.paragraph;
      if (!first) {
        throw new Error("Table cell missing expected paragraph element");
      }
      const last = cell.content[cell.content.length - 1];
      rowIndices.push({ start: first.elements[0].startIndex, end: last.endIndex });
    }
    indices.push(rowIndices);
  }

  return indices;
}

/**
 * Move the finished doc to the output folder. If that folder can't be used
 * (missing, or not shared with the service account: a routing-sheet mistake)
 * and a different fallback folder is given (the default output folder), move it
 * there instead and log a warning, rather than leaving the doc in staging. A
 * temporary error (e.g. a 403 rate limit) rethrows: the doc step is retried.
 */
async function moveToOutputFolder(drive, fileId, folderId, fallbackFolderId) {
  try {
    await moveToFolder(drive, fileId, folderId);
  } catch (err) {
    const status = Number(err?.status ?? err?.response?.status);
    if (!fallbackFolderId || fallbackFolderId === folderId || !FOLDER_UNUSABLE_STATUSES.has(status) ||
      isTemporaryGoogleError(err)) {
      throw err;
    }
    console.warn(`Output folder ${folderId} couldn't be used (${err.message}); ` +
      `moved the doc to the default output folder (${fallbackFolderId}) instead`);
    await moveToFolder(drive, fileId, fallbackFolderId);
  }
}

/**
 * Move a file into a target Drive folder. Works with Shared Drives.
 */
async function moveToFolder(drive, fileId, folderId) {
  const { data: file } = await drive.files.get({
    fileId,
    fields: "parents",
    supportsAllDrives: true,
  });

  const previousParents = (file.parents || []).join(",");

  await drive.files.update({
    fileId,
    addParents: folderId,
    removeParents: previousParents,
    supportsAllDrives: true,
  });
}

/**
 * Set the usdr_translation_review property on the doc using Drive's
 * `properties` field (not `appProperties`) so any OAuth client — including
 * the editor add-on — can read it. Value is the translation file ID.
 */
async function setDocumentProperty(drive, fileId, translationFileId) {
  await drive.files.update({
    fileId,
    requestBody: {
      properties: { [DOC_PROPERTY_KEY]: translationFileId },
    },
    supportsAllDrives: true,
  });
}

module.exports = {
  createTranslationDoc,
  moveToOutputFolder,
  getCellIndices,
  reviewNotes,
  structureRequests,
  DOC_PROPERTY_KEY,
};
