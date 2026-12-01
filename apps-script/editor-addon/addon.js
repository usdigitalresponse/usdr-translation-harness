// Editor Add-on: adds "USDR Multilingual Plain Language Assistant" menu to translation output docs.
//
// The Translate Cloud Run function sets the "usdr_translation_review" property
// on the Drive file via the Drive API v3 `properties` field. This add-on reads
// it using the Advanced Drive Service (Drive API v3), NOT PropertiesService
// (which is a separate, Apps Script-only storage layer).

var HTTP_OK = 200;
var DOC_PROPERTY_KEY = "usdr_translation_review";
var SIDEBAR_CHECKS_KEY = "SIDEBAR_CHECKS";
var SIDEBAR_OPENED_AT_KEY = "SIDEBAR_OPENED_AT";
var HIGHLIGHT_COLOR = "#FFD700";
var HIGHLIGHT_COLORS_ALT = ["#A8D8FF", "#C5B4E3", "#A8E6CF", "#FFB7B2", "#FFDAA5"];
var COL_BLOCK_ID = 0;
var COL_ORIGINAL = 1;
var COL_TRANSLATED = 2;
// Doc-local row identifier for two-column documents, which have no ID column.
// Deliberately NOT the "b01"/"b05a" format extract emits: the table can skip
// IDs, so a row index cannot reconstruct the real one and must not pretend to.
var LOCAL_ROW_ID_PREFIX = "row-";
var TABLE_COLUMNS = 3;
var DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
// Drive property the plain-language-eval function sets on each eval JSON
// (must match SOURCE_FILE_ID_PROPERTY in cloud-run/plain-language-eval).
var PL_EVAL_SOURCE_PROPERTY_KEY = "plainLanguageEvalSourceFileId";
// Search every Shared Drive the user belongs to. The default corpus ("user")
// only covers files the user created, opened, or had shared directly — so a
// reviewer who never opened a service-account-written eval file in Drive
// wouldn't find it, even with Shared Drive access.
var DRIVE_SEARCH_CORPORA = "allDrives";

// ── Drive property access ────────────────────────────────────────────────

// Sandbox override: set this script property to a translation JSON file ID (or
// any placeholder) to work on a doc that has no usdr_translation_review Drive
// property. Unset in production, where the property comes from Translate.
var SANDBOX_FILE_ID_KEY = "SANDBOX_TRANSLATION_FILE_ID";
var SANDBOX_EVAL_FILE_ID_KEY = "SANDBOX_EVAL_FILE_ID";
var SANDBOX_PL_EVAL_FILE_ID_KEY = "SANDBOX_PL_EVAL_FILE_ID";
// The environment's default translation prompt doc (Translate's
// TRANSLATION_PROMPT_DOC_ID), for "View prompt" on translations made before
// Translate recorded the prompt doc it used
var DEFAULT_PROMPT_DOC_ID_KEY = "DEFAULT_TRANSLATION_PROMPT_DOC_ID";

/**
 * Look up the translation JSON file ID from the active document's Drive
 * file properties. The Translate function sets this when creating the doc.
 * Uses the Drive API v3 Advanced Service (not PropertiesService).
 * @returns {string|null} Drive file ID of the translation JSON, or null
 */
function getTranslationFileId_() {
  var override = PropertiesService.getScriptProperties().getProperty(SANDBOX_FILE_ID_KEY);
  if (override) return override;

  var docId = DocumentApp.getActiveDocument().getId();
  try {
    var file = Drive.Files.get(docId, { fields: "properties", supportsAllDrives: true });
    return (file.properties && file.properties[DOC_PROPERTY_KEY]) || null;
  } catch (e) {
    Logger.log("Could not read Drive file properties: " + e.message);
    return null;
  }
}

// ── Translation JSON from Drive ──────────────────────────────────────────

/**
 * Fetch and parse the translation JSON from Drive.
 * @returns {Object|null} Parsed translation JSON with blocks, metadata, etc.
 */
function getTranslationJson_() {
  var fileId = getTranslationFileId_();
  if (!fileId) return null;
  try {
    var content = Drive.Files.get(fileId, {
      alt: "media",
      supportsAllDrives: true,
    });
    return typeof content === "string" ? JSON.parse(content) : content;
  } catch (e) {
    Logger.log("Could not fetch translation JSON: " + e.message);
    return null;
  }
}

/**
 * The prompt doc for the sidebar's "View prompt" link: the one Translate
 * recorded, else (older translations) the DEFAULT_TRANSLATION_PROMPT_DOC_ID
 * Script Property.
 * @param {Object} json Translation JSON
 * @returns {string|null} Doc ID, or null (no link)
 */
function promptDocId_(json) {
  return json.translationPromptDocId ||
    PropertiesService.getScriptProperties().getProperty(DEFAULT_PROMPT_DOC_ID_KEY) || null;
}

// ── Sidebar data ─────────────────────────────────────────────────────────

/**
 * Build the data payload for the sidebar UI. Flattens per-block metadata
 * items (alt_translations, terms_flagged, etc.) into flat arrays with a
 * sequential index per section. Each item gets a block_id and block_index
 * appended so the sidebar can map back to the document table.
 *
 * The flattening order must match buildSidebarKeyToBlockMap() in the
 * Capture Feedback function — both produce "section::flatIndex" keys.
 *
 * @returns {{ data: Object|null, checks: Object }} Sidebar payload and
 *   persisted review state ({ status, flagged })
 */
function getSidebarData() {
  var json = getTranslationJson_();
  if (!json) return { data: null, checks: {} };

  var blocks = json.blocks || [];
  var sections = {
    alt_translations: [],
    terms_flagged_for_clarification: [],
    back_translation_of_key_phrases: [],
    glossary_cross_check: [],
  };

  for (var i = 0; i < blocks.length; i++) {
    var block = blocks[i];
    var blockId = block.id || "b" + (i + 1);

    var sectionKeys = [
      "alt_translations",
      "terms_flagged_for_clarification",
      "back_translation_of_key_phrases",
      "glossary_cross_check",
    ];

    for (var s = 0; s < sectionKeys.length; s++) {
      var key = sectionKeys[s];
      var items = block[key] || [];
      for (var j = 0; j < items.length; j++) {
        var item = {};
        var keys = Object.keys(items[j]);
        for (var k = 0; k < keys.length; k++) {
          item[keys[k]] = items[j][keys[k]];
        }
        item.block_id = blockId;
        item.block_index = i;
        sections[key].push(item);
      }
    }
  }

  var rawChecks = PropertiesService.getDocumentProperties().getProperty(SIDEBAR_CHECKS_KEY);

  return {
    data: {
      alt_translations: sections.alt_translations,
      terms_flagged_for_clarification: sections.terms_flagged_for_clarification,
      back_translation_of_key_phrases: sections.back_translation_of_key_phrases,
      glossary_cross_check: sections.glossary_cross_check,
      blocks: blocks,
      metadata: json.metadata || null,
      sourceFileId: json.sourceFileId || null,
      statute_urls: json.statute_urls || {},
      translationPromptDocId: promptDocId_(json),
    },
    checks: rawChecks ? JSON.parse(rawChecks) : {},
  };
}

/**
 * Persist the sidebar's review state to document properties.
 * Called by the sidebar on a debounced timer after each status change.
 * @param {Object} checks - { status: { key: status }, flagged: { key: true } }
 */
function saveSidebarChecks(checks) {
  PropertiesService.getDocumentProperties()
    .setProperty(SIDEBAR_CHECKS_KEY, JSON.stringify(checks || {}));
  return true;
}

// ── Highlighting ─────────────────────────────────────────────────────────

/**
 * Find the first table element in the document body.
 * Translation output docs have a three-column table (Block ID | English | Spanish).
 * @param {GoogleAppsScript.Document.Body} [body] - Document body, defaults to active doc
 * @returns {GoogleAppsScript.Document.Table|null}
 */
function getFirstTable_(body) {
  body = body || DocumentApp.getActiveDocument().getBody();
  for (var i = 0; i < body.getNumChildren(); i++) {
    if (body.getChild(i).getType() === DocumentApp.ElementType.TABLE) {
      return body.getChild(i).asTable();
    }
  }
  return null;
}

/**
 * Return column indices for the table layout. Old docs have 2 columns
 * (English | Spanish); new docs have 3 (Block ID | English | Spanish).
 */
function getColumnLayout_(table) {
  var numCols = table.getRow(0).getNumCells();
  if (numCols >= TABLE_COLUMNS) {
    return { blockId: COL_BLOCK_ID, original: COL_ORIGINAL, translated: COL_TRANSLATED, total: TABLE_COLUMNS };
  }
  return { blockId: -1, original: 0, translated: 1, total: 2 };
}

/**
 * Real block ID for a table row, or "" when the document cannot supply one.
 *
 * Two-column documents predate the block ID column. Their IDs are genuinely
 * unknown: extract emits sequential-with-gaps IDs ("b01", "b02", "b04") plus
 * sub-item IDs ("b05a"), so a row index cannot reconstruct them. Callers must
 * treat "" as "cannot target by ID" and fall back to matching on text, rather
 * than comparing against a synthesized ID that can never match.
 *
 * @param {GoogleAppsScript.Document.TableRow} tableRow
 * @param {{blockId: number}} cols - Layout from getColumnLayout_()
 * @returns {string} The block ID, or "" if the document has no ID column.
 */
function rowBlockId_(tableRow, cols) {
  if (cols.blockId < 0) return "";
  return tableRow.getCell(cols.blockId).getText().trim();
}

function escapeRegex_(str) {
  return str.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
}

function escapeReplacement_(str) {
  return str.replace(/\$/g, '$$$$');
}

/**
 * Set background color on all occurrences of needle within a table cell.
 * Pass null for color to clear highlighting.
 * @param {GoogleAppsScript.Document.TableCell} cell
 * @param {string} needle - Text to find and highlight
 * @param {string|null} color - Hex color or null to clear
 * @returns {boolean} Whether any occurrence was found
 */
function paintInCell_(cell, needle, color) {
  var normalNeedle = straightenQuotes_(needle);
  var found = false;
  for (var p = 0; p < cell.getNumChildren(); p++) {
    var child = cell.getChild(p);
    if (child.getType() === DocumentApp.ElementType.PARAGRAPH) {
      var textEl = child.asText();
      var content = straightenQuotes_(textEl.getText());
      var idx = content.indexOf(normalNeedle);
      while (idx !== -1) {
        textEl.setBackgroundColor(idx, idx + needle.length - 1, color);
        found = true;
        idx = content.indexOf(normalNeedle, idx + 1);
      }
    }
  }
  return found;
}

function paintEntireCell_(cell, color) {
  for (var p = 0; p < cell.getNumChildren(); p++) {
    var child = cell.getChild(p);
    if (child.getType() === DocumentApp.ElementType.PARAGRAPH) {
      var textEl = child.asText();
      var len = textEl.getText().length;
      if (len > 0) textEl.setBackgroundColor(0, len - 1, color);
    }
  }
}

function straightenQuotes_(s) {
  return s.replace(/[‘’′]/g, "'").replace(/[“”″]/g, '"');
}

function findInCell_(cell, needle) {
  var normalNeedle = straightenQuotes_(needle);
  for (var p = 0; p < cell.getNumChildren(); p++) {
    var child = cell.getChild(p);
    if (child.getType() === DocumentApp.ElementType.PARAGRAPH) {
      var content = child.asText().getText();
      var idx = straightenQuotes_(content).indexOf(normalNeedle);
      if (idx !== -1) {
        return { textEl: child.asText(), start: idx, end: idx + needle.length - 1 };
      }
    }
  }
  return null;
}

/**
 * Highlight an original phrase and its translation across ALL matching rows.
 * Returns which block IDs matched so the sidebar can show occurrence count.
 * Sets the cursor to the first match in the English column.
 * @param {string} originalText - English phrase to highlight
 * @param {string} translationText - Spanish phrase to highlight
 * @returns {{ matchedBlockIds: string[], original: string, translation: string }}
 */
function paintHighlight(originalText, translationText, transVariants, origVariants) {
  var table = getFirstTable_();
  var result = { original: "not_found", translation: "not_found", matchedBlockIds: [] };
  if (!table || table.getNumRows() < 2) return result;

  var cols = getColumnLayout_(table);
  var origTrimmed = (originalText || "").trim();
  var transTrimmed = (translationText || "").trim();
  var tVariants = transVariants || [];
  var oVariants = origVariants || [];

  // Build color maps: each variant phrase gets its own alt color
  var transColorMap = {};
  for (var v = 0; v < tVariants.length; v++) {
    transColorMap[tVariants[v]] = HIGHLIGHT_COLORS_ALT[v % HIGHLIGHT_COLORS_ALT.length];
  }
  var origColorMap = {};
  for (var v = 0; v < oVariants.length; v++) {
    origColorMap[oVariants[v]] = HIGHLIGHT_COLORS_ALT[v % HIGHLIGHT_COLORS_ALT.length];
  }

  var firstHitSet = false;

  for (var row = 1; row < table.getNumRows(); row++) {
    var tableRow = table.getRow(row);
    var engCell = tableRow.getCell(cols.original);
    var spaCell = tableRow.getCell(cols.translated);
    var engText = engCell.getText();
    var spaText = spaCell.getText();
    var engNorm = straightenQuotes_(engText);
    var spaNorm = straightenQuotes_(spaText);

    var engMatches = origTrimmed && engNorm.indexOf(straightenQuotes_(origTrimmed)) !== -1;
    var spaMatches = transTrimmed && spaNorm.indexOf(straightenQuotes_(transTrimmed)) !== -1;

    if (!engMatches && !spaMatches) continue;

    var blockId = rowBlockId_(tableRow, cols);
    if (blockId) result.matchedBlockIds.push(blockId);

    if (engMatches) {
      paintInCell_(engCell, origTrimmed, HIGHLIGHT_COLOR);
      result.original = "found";
      if (spaMatches) {
        paintInCell_(spaCell, transTrimmed, HIGHLIGHT_COLOR);
        result.translation = "found";
      } else {
        for (var vi = 0; vi < tVariants.length; vi++) {
          if (spaNorm.indexOf(straightenQuotes_(tVariants[vi])) !== -1) {
            paintInCell_(spaCell, tVariants[vi], transColorMap[tVariants[vi]]);
            break;
          }
        }
      }
    } else {
      // spaMatches is true
      paintInCell_(spaCell, transTrimmed, HIGHLIGHT_COLOR);
      result.translation = "found";
      for (var vi = 0; vi < oVariants.length; vi++) {
        if (engNorm.indexOf(straightenQuotes_(oVariants[vi])) !== -1) {
          paintInCell_(engCell, oVariants[vi], origColorMap[oVariants[vi]]);
          break;
        }
      }
    }

    if (!firstHitSet && engMatches) {
      var hit = findInCell_(engCell, origTrimmed);
      if (hit) {
        try {
          var doc = DocumentApp.getActiveDocument();
          doc.setSelection(doc.newRange().addElement(hit.textEl, hit.start, hit.end).build());
        } catch (e) { /* non-fatal */ }
      }
      firstHitSet = true;
    }
  }

  return result;
}

/**
 * Remove highlighting for a specific phrase pair across all table rows.
 * @param {string} originalText - English phrase to un-highlight
 * @param {string} translationText - Spanish phrase to un-highlight
 */
function clearHighlight(originalText, translationText) {
  var table = getFirstTable_();
  if (!table || table.getNumRows() < 2) return;

  var cols = getColumnLayout_(table);
  var origTrimmed = (originalText || "").trim();
  var transTrimmed = (translationText || "").trim();

  for (var row = 1; row < table.getNumRows(); row++) {
    if (origTrimmed) paintInCell_(table.getRow(row).getCell(cols.original), origTrimmed, null);
    if (transTrimmed) paintInCell_(table.getRow(row).getCell(cols.translated), transTrimmed, null);
  }
}

/**
 * Clear all background highlighting from the English and Spanish columns.
 * Leaves the Block ID column untouched.
 */
function clearHighlightColumns_() {
  var table = getFirstTable_();
  if (!table || table.getNumRows() < 2) return;
  var cols = getColumnLayout_(table);
  for (var row = 1; row < table.getNumRows(); row++) {
    paintEntireCell_(table.getRow(row).getCell(cols.original), null);
    paintEntireCell_(table.getRow(row).getCell(cols.translated), null);
  }
}

/**
 * Combined clear-then-paint in a single server call. Clears all highlighting
 * from English and Spanish columns, then paints the new phrase pair.
 * Eliminates the two-round-trip race between clearHighlight and paintHighlight.
 */
function swapHighlight(oldOriginal, oldTranslation, newOriginal, newTranslation, transVariants, origVariants) {
  clearHighlightColumns_();
  return paintHighlight(newOriginal, newTranslation, transVariants, origVariants);
}

/**
 * Remove all gold highlighting from every cell in the translation table.
 * Called when the sidebar opens and when it closes.
 */
function clearAllHighlights() {
  var table = getFirstTable_();
  if (!table) return;
  var cols = getColumnLayout_(table);
  for (var row = 1; row < table.getNumRows(); row++) {
    for (var col = 0; col < cols.total; col++) {
      var cell = table.getRow(row).getCell(col);
      for (var p = 0; p < cell.getNumChildren(); p++) {
        var child = cell.getChild(p);
        if (child.getType() === DocumentApp.ElementType.PARAGRAPH) {
          var text = child.asText();
          var len = text.getText().length;
          if (len > 0) text.setBackgroundColor(0, len - 1, null);
        }
      }
    }
  }
}

// ── Orphan / highlight availability checks ───────────────────────────────

/**
 * Extract all text from the translation table, separated by column.
 * Used by the sidebar to check which items can be highlighted, and by
 * checkItemsExist() to detect orphans.
 * @returns {{ english: string, spanish: string }}
 */
function getDocTextForHighlightCheck() {
  var table = getFirstTable_();
  if (!table || table.getNumRows() < 2) return { english: "", spanish: "" };

  var cols = getColumnLayout_(table);
  var english = [];
  var spanish = [];
  for (var row = 1; row < table.getNumRows(); row++) {
    english.push(table.getRow(row).getCell(cols.original).getText());
    spanish.push(table.getRow(row).getCell(cols.translated).getText());
  }
  return { english: english.join("\n"), spanish: spanish.join("\n") };
}

/**
 * Generate a lightweight hash of the document text to detect edits.
 * Returns "hash:length" so the sidebar can tell if the doc changed.
 * @returns {string}
 */
function getDocEditToken() {
  var text = DocumentApp.getActiveDocument().getBody().getText();
  var hash = 0;
  for (var i = 0; i < text.length; i++) {
    hash = ((hash << 5) - hash) + text.charCodeAt(i);
    hash |= 0;
  }
  return hash + ":" + text.length;
}

/**
 * Check which reviewable items are "orphans" — their original or translated
 * text no longer appears in the document, meaning the reviewer edited it.
 * Orphan status is sent to Capture Feedback and used to distinguish signals
 * like "accepted_then_changed" vs. "accepted".
 * @returns {Object} Map of "section::index" -> true for orphaned items
 */
function checkItemsExist() {
  var res = getSidebarData();
  if (!res || !res.data) return {};

  var docText = getDocTextForHighlightCheck();
  var english = straightenQuotes_((docText.english || "").normalize("NFC"));
  var spanish = straightenQuotes_((docText.spanish || "").normalize("NFC"));
  var orphans = {};

  var sectionKeys = [
    "alt_translations",
    "terms_flagged_for_clarification",
    "back_translation_of_key_phrases",
  ];

  for (var s = 0; s < sectionKeys.length; s++) {
    var key = sectionKeys[s];
    var items = res.data[key] || [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var origPhrase = (item.original_phrase || item.original_text || "").trim();
      var transPhrase = (item.primary_translation || item.translation || "").trim();

      var origMissing = origPhrase && english.indexOf(straightenQuotes_(origPhrase.normalize("NFC"))) === -1;
      var transMissing = transPhrase && spanish.indexOf(straightenQuotes_(transPhrase.normalize("NFC"))) === -1;

      if (origMissing || transMissing) {
        orphans[key + "::" + i] = true;
      }
    }
  }

  return orphans;
}

// ── Sidebar actions ─────────────────────────────────────────────────────

/**
 * Replace text in a single table cell using Apps Script's replaceText().
 * Only calls replaceText if the cell actually contains currentText
 * (avoids silent no-ops from regex mismatches).
 * @param {GoogleAppsScript.Document.TableCell} cell
 * @param {string} currentText - Literal text to look for
 * @param {string} pattern - Regex-escaped version of currentText
 * @param {string} replacement - Replacement string (with $ escaped)
 * @returns {number} Number of occurrences found
 */
function replaceInCell_(cell, currentText, pattern, replacement) {
  var cellText = cell.getText();
  var count = cellText.split(currentText).length - 1;
  if (count > 0) {
    cell.replaceText(pattern, replacement);
  }
  return count;
}

/**
 * Find the table row index for a given block ID.
 * @param {GoogleAppsScript.Document.Table} table
 * @param {string} blockId
 * @returns {number} 1-based row index, or -1 if not found
 */
function findRowByBlockId_(table, cols, blockId) {
  if (cols.blockId < 0) return -1;
  for (var row = 1; row < table.getNumRows(); row++) {
    if (table.getRow(row).getCell(cols.blockId).getText().trim() === blockId) {
      return row;
    }
  }
  return -1;
}

/**
 * Replace a translation phrase in the document with an alternative.
 *
 * @param {string} currentText - The current translation text to replace
 * @param {string} altText - The alternative translation to insert
 * @param {string} blockId - Block ID to target for single-block replace
 * @param {boolean} replaceAll - If true, replace in every row that contains currentText
 * @returns {{ replaced: boolean, count: number, blockIds: string[] }}
 */
function replaceTranslationInDoc(currentText, altText, blockId, replaceAll) {
  var result = { replaced: false, count: 0, blockIds: [], snapshots: {} };

  currentText = (currentText || '').trim();
  altText     = (altText || '').trim();
  if (!currentText || !altText || currentText === altText) return result;

  var doc   = DocumentApp.getActiveDocument();
  var body  = doc.getBody();
  var table = getFirstTable_(body);

  var pattern     = escapeRegex_(currentText);
  var replacement = escapeReplacement_(altText);

  // replaceAll can be: true (all rows), false (single blockId), or an array of block IDs
  var targetIds = Array.isArray(replaceAll) ? replaceAll : null;

  if (table && table.getNumRows() >= 2) {
    var cols = getColumnLayout_(table);
    if (replaceAll === true || targetIds) {
      for (var row = 1; row < table.getNumRows(); row++) {
        var tableRow = table.getRow(row);
        var rowBlockId = rowBlockId_(tableRow, cols);
        if (targetIds && rowBlockId && targetIds.indexOf(rowBlockId) < 0) continue;
        var cell = tableRow.getCell(cols.translated);
        var before = cell.getText();
        var count = replaceInCell_(cell, currentText, pattern, replacement);
        if (count > 0) {
          result.replaced = true;
          result.count += count;
          if (rowBlockId) {
            result.blockIds.push(rowBlockId);
            result.snapshots[rowBlockId] = before;
          }
        }
      }
    } else {
      var targetRow = blockId ? findRowByBlockId_(table, cols, blockId) : -1;
      if (targetRow >= 1) {
        var cell = table.getRow(targetRow).getCell(cols.translated);
        var before = cell.getText();
        var count = replaceInCell_(cell, currentText, pattern, replacement);
        if (count > 0) {
          result.replaced = true;
          result.count = count;
          result.blockIds.push(blockId);
          result.snapshots[blockId] = before;
        }
      } else if (cols.blockId < 0) {
        for (var row = 1; row < table.getNumRows(); row++) {
          var count = replaceInCell_(table.getRow(row).getCell(cols.translated), currentText, pattern, replacement);
          if (count > 0) {
            result.replaced = true;
            result.count += count;
          }
        }
      }
    }
  } else {
    var bodyText = body.getText();
    var count = bodyText.split(currentText).length - 1;
    if (count > 0) {
      body.replaceText(pattern, replacement);
      result.replaced = true;
      result.count = count;
    }
  }

  return result;
}

/**
 * Revert an alternative by restoring pre-replacement cell text.
 *
 * @param {Object<string, string>} snapshots - blockId → original cell text before the replacement
 * @returns {{ reverted: boolean, count: number, failed: string[] }}
 */
function revertAlternativeInDoc(snapshots) {
  var result = { reverted: false, count: 0, failed: [] };
  if (!snapshots || typeof snapshots !== 'object') return result;

  var doc   = DocumentApp.getActiveDocument();
  var body  = doc.getBody();
  var table = getFirstTable_(body);
  if (!table || table.getNumRows() < 2) return result;

  var cols = getColumnLayout_(table);
  var blockIds = Object.keys(snapshots);

  for (var i = 0; i < blockIds.length; i++) {
    var bid = blockIds[i];
    var row = findRowByBlockId_(table, cols, bid);
    if (row < 1) {
      result.failed.push(bid);
      continue;
    }
    var cell = table.getRow(row).getCell(cols.translated);
    cell.setText(snapshots[bid]);
    result.reverted = true;
    result.count++;
  }

  return result;
}

function generateReviewDocx() {
  var result = getSidebarData();
  if (!result || !result.data) return null;
  var data = result.data;

  var docName = DocumentApp.getActiveDocument().getName();
  var tempDoc = DocumentApp.create("AI Suggestions — " + docName);
  var body = tempDoc.getBody();

  var meta = data.metadata || {};
  if (meta.source_language || meta.target_language) {
    body.appendParagraph(
      (meta.source_language || "?") + " → " + (meta.target_language || "?")
    ).setHeading(DocumentApp.ParagraphHeading.SUBTITLE);
  }
  if (meta.overall_notes) {
    body.appendParagraph(meta.overall_notes);
  }

  appendSection_(body, "Alternative Translations", data.alt_translations,
    ["Original Phrase", "Primary Translation", "Alternative", "Rationale"],
    ["original_phrase", "primary_translation", "alt_translation", "rationale"]);

  appendSection_(body, "Terms Flagged for Clarification", data.terms_flagged_for_clarification,
    ["Original Phrase", "Translation", "Clarification Needed"],
    ["original_phrase", "translation", "needed_clarification"]);

  appendSection_(body, "Back Translation of Key Phrases", data.back_translation_of_key_phrases,
    ["Original Phrase", "Translation", "Back Translation"],
    ["original_phrase", "translation", "back_translation"]);

  appendSection_(body, "Glossary Cross-Check", data.glossary_cross_check,
    ["Term", "Translation", "Status", "Note"],
    ["term", "translation", "status", "note"]);

  tempDoc.saveAndClose();

  var tempId = tempDoc.getId();
  try {
    var exportUrl = "https://www.googleapis.com/drive/v3/files/" +
      tempId + "/export?mimeType=" + encodeURIComponent(DOCX_MIME);
    var response = UrlFetchApp.fetch(exportUrl, {
      headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
    });
    var base64 = Utilities.base64Encode(response.getBlob().getBytes());
    Drive.Files.update({trashed: true}, tempId);
    return base64;
  } catch (e) {
    Logger.log("DOCX export failed: " + e.message);
    try { Drive.Files.update({trashed: true}, tempId); } catch (ignored) {}
    return null;
  }
}
function appendSection_(body, title, items, headers, fields) {
  if (!items || items.length === 0) return;

  body.appendParagraph(title)
    .setHeading(DocumentApp.ParagraphHeading.HEADING2);

  var rows = [headers];
  for (var i = 0; i < items.length; i++) {
    var row = [];
    for (var f = 0; f < fields.length; f++) {
      var val = items[i][fields[f]];
      row.push(val != null ? String(val) : "");
    }
    rows.push(row);
  }
  var table = body.appendTable(rows);

  var headerRow = table.getRow(0);
  for (var h = 0; h < headerRow.getNumCells(); h++) {
    headerRow.getCell(h).editAsText().setBold(true);
  }
}

// ── Evaluation ───────────────────────────────────────────────────────────
//
// The reviewer's current doc content is what gets scored, not the stored
// translation JSON — so re-running after edits reflects those edits. Results
// are cached in document properties so reopening the sidebar doesn't re-call
// the model.

var EVAL_FUNCTION_URL_KEY = "EVAL_QUALITY_FUNCTION_URL";

/**
 * Read the Block ID / English / Spanish table into blocks for the eval function.
 */
function extractDocBlocks_() {
  var table = getFirstTable_();
  if (!table || table.getNumRows() < 2) return [];

  var cols = getColumnLayout_(table);
  var blocks = [];
  for (var row = 1; row < table.getNumRows(); row++) {
    var tableRow = table.getRow(row);
    var blockId = rowBlockId_(tableRow, cols) || (LOCAL_ROW_ID_PREFIX + row);
    var original = tableRow.getCell(cols.original).getText().trim();
    var translated = tableRow.getCell(cols.translated).getText().trim();
    if (!original && !translated) continue;
    blocks.push({
      id: blockId,
      original_text: original,
      translated_text: translated,
    });
  }
  return blocks;
}

/**
 * Request body for the Eval Quality function.
 * @param {Array} blocks - the doc's English/Spanish rows (extractDocBlocks_)
 * @param {boolean} [skipIfUnchanged] - ask the function to return the doc's
 *   saved result instead of re-running the models when the text, models and
 *   rubric haven't changed (the response then has cached: true)
 */
function buildEvalPayload_(blocks, skipIfUnchanged) {
  var json = getTranslationJson_();
  var metadata = (json && json.metadata) || {};
  return {
    skipIfUnchanged: skipIfUnchanged === true,
    documentId: DocumentApp.getActiveDocument().getId(),
    // Fingerprint of what we're evaluating; the function stores it so a later
    // open can detect the doc changed, without keeping the whole translation.
    contentHash: hashBlocks_(blocks),
    blocks: blocks,
    metadata: {
      source_language: metadata.source_language || "English",
      target_language: metadata.target_language || "Spanish",
      overall_notes: metadata.overall_notes || "",
    },
  };
}

// Maps the eval function's raw dimension keys to the short keys the sidebar
// (DIMENSIONS[].key in Evaluationsidebar.html) renders.
var EVAL_DIM_KEYS = [
  { raw: "accuracy_and_relevance", key: "accuracy" },
  { raw: "clarity_and_simplicity", key: "clarity" },
  { raw: "cultural_sensitivity", key: "cultural" },
  { raw: "active_voice_and_tone", key: "voice" },
  { raw: "consistency_and_style", key: "consistency" },
];

// Fix-priority severity, most severe first, for compiling one rating from many.
var PRIORITY_ORDER = ["Critical", "High", "Medium", "Low"];

function round1_(n) {
  return Math.round(n * 10) / 10;
}

/**
 * Pull one model's evaluation into the flat per-dimension shape the sidebar
 * uses, keeping the full raw scores object for the strengths/issues breakdown.
 */
function normalizeModelScores_(evaluation) {
  var scores = evaluation.scores || {};
  var flat = {
    weightedOverall: scores.weighted_overall_score !== undefined
      ? scores.weighted_overall_score : "",
    priorityRating: scores.overall_priority_rating || "",
  };
  EVAL_DIM_KEYS.forEach(function (d) {
    var node = scores[d.raw];
    flat[d.key] = node && node.score !== undefined && node.score !== null ? node.score : "";
  });
  return {
    provider: evaluation.provider || "",
    model: evaluation.model || "",
    scores: flat,
    raw: scores,
  };
}

/** Average a numeric field across models, ignoring blanks. "" if none numeric. */
function averageField_(models, field) {
  var nums = models
    .map(function (m) { return parseFloat(m.scores[field]); })
    .filter(function (n) { return !isNaN(n); });
  if (!nums.length) return "";
  var sum = nums.reduce(function (a, b) { return a + b; }, 0);
  return round1_(sum / nums.length);
}

/** Compile a single fix-priority rating from several — take the most severe. */
function mostSeverePriority_(models) {
  for (var i = 0; i < PRIORITY_ORDER.length; i++) {
    for (var j = 0; j < models.length; j++) {
      if (models[j].scores.priorityRating === PRIORITY_ORDER[i]) {
        return PRIORITY_ORDER[i];
      }
    }
  }
  return "";
}

/**
 * Compile every succeeded model evaluation into the shape
 * Evaluationsidebar.html renders: an averaged headline score plus a per-model
 * breakdown. With a single active model this collapses to that model's scores.
 */
function compileEvalData_(evaluations) {
  var models = evaluations.map(normalizeModelScores_);

  var compiled = {
    weightedOverall: averageField_(models, "weightedOverall"),
    priorityRating: mostSeverePriority_(models),
  };
  EVAL_DIM_KEYS.forEach(function (d) {
    compiled[d.key] = averageField_(models, d.key);
  });

  return {
    timestamp: new Date().toISOString(),
    scores: compiled,
    models: models,
    // Kept for single-model fallback rendering.
    raw_eval_text: JSON.stringify(models[0].raw),
  };
}

/**
 * Stable fingerprint of the evaluated content, so a cached result can be
 * told apart from a doc that has since been edited. Order-sensitive over the
 * English/Spanish pairs; whitespace already trimmed by extractDocBlocks_.
 */
function hashBlocks_(blocks) {
  var joined = blocks
    .map(function (b) { return b.original_text + "" + b.translated_text; })
    .join("");
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.MD5, joined, Utilities.Charset.UTF_8
  );
  return digest
    .map(function (byte) { return ("0" + (byte & 0xff).toString(16)).slice(-2); })
    .join("");
}

/**
 * Find the active doc's most recent eval result. The eval function tags each
 * combined result file with a public Drive property documentId; query for the
 * newest and return its file id, or null if the doc has none yet.
 */
function findLatestResultFileId_(documentId) {
  try {
    var res = Drive.Files.list({
      q: "properties has { key='documentId' and value='" + documentId + "' } and trashed = false",
      orderBy: "createdTime desc",
      pageSize: 1,
      fields: "files(id)",
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      corpora: DRIVE_SEARCH_CORPORA,
    });
    var files = (res && res.files) || [];
    return files.length ? files[0].id : null;
  } catch (e) {
    Logger.log("Could not query Drive for latest result: " + e.message);
    return null;
  }
}

// A timestamp that ends in a UTC marker ("Z") or offset ("+00:00")
var TIMESTAMP_OFFSET_PATTERN = /(Z|[+-]\d{2}:\d{2})$/;
// Python's isoformat has microseconds; dates keep milliseconds
var EXTRA_FRACTION_DIGITS_PATTERN = /(\.\d{3})\d+/;

/**
 * An eval result's saved time as an ISO string the sidebar can show in the
 * viewer's time zone. The Eval Quality function writes UTC; results saved
 * before 2026-11-18 have no offset, so a time without one is read as UTC
 * (otherwise it would show as local time, hours off). Returns the input
 * unchanged if it can't be parsed.
 */
function normalizeEvalTimestamp_(value) {
  if (!value) return value;
  var text = String(value).replace(EXTRA_FRACTION_DIGITS_PATTERN, "$1");
  if (!TIMESTAMP_OFFSET_PATTERN.test(text)) text += "Z";
  var date = new Date(text);
  return isNaN(date.getTime()) ? value : date.toISOString();
}

/**
 * Load and compile a full evaluation from its Drive JSON file. Returns the
 * sidebar-shaped DATA (with contentHash/timestamp from the file), or null if
 * the file can't be read.
 */
function loadEvalFromLocation_(fileId) {
  var content;
  try {
    content = DriveApp.getFileById(fileId).getBlob().getDataAsString("UTF-8");
  } catch (e) {
    Logger.log("Could not read evaluation file " + fileId + ": " + e.message);
    return null;
  }

  var parsed;
  try {
    parsed = JSON.parse(content);
  } catch (e) {
    Logger.log("Evaluation file " + fileId + " was unparseable: " + e.message);
    return null;
  }

  var succeeded = (parsed.evaluations || []).filter(function (e) { return !e.error; });
  if (!succeeded.length) return null;

  // The stored file carries a contentHash (for staleness).
  var data = compileEvalData_(succeeded);
  data.contentHash = parsed.contentHash || "";
  if (parsed.evaluatedAt) data.timestamp = normalizeEvalTimestamp_(parsed.evaluatedAt);
  return data;
}

/**
 * Read the active doc's latest evaluation straight from its Drive JSON file —
 * the single source of truth. No Document Properties involved. Staleness comes
 * from the blocks recorded in the file vs the doc's current content.
 */
function getEvalData() {
  var override = PropertiesService.getScriptProperties().getProperty(SANDBOX_EVAL_FILE_ID_KEY);
  var fileId = override || findLatestResultFileId_(DocumentApp.getActiveDocument().getId());
  if (!fileId) return null;

  var data = loadEvalFromLocation_(fileId);
  if (!data) return null;

  try {
    var currentHash = hashBlocks_(extractDocBlocks_());
    data.stale = data.contentHash ? data.contentHash !== currentHash : false;
  } catch (e) {
    data.stale = false;
  }
  return data;
}

/**
 * Run (or, with skipIfUnchanged, possibly reuse) an evaluation of the doc's
 * current table and return sidebar-shaped DATA. With skipIfUnchanged (the ↻
 * button), an unchanged doc gets its saved result back without calling the
 * models: DATA.cached is true and DATA.timestamp is when it was evaluated.
 * DATA.limitReached: the same input has been evaluated EVAL_RERUN_LIMIT times
 * (Eval Quality's setting), so it won't run again until the translation or
 * rubric changes; the saved result comes back instead.
 * @param {boolean} [skipIfUnchanged]
 */
function evaluateTranslationFromSidebar(skipIfUnchanged) {
  var evalUrl = PropertiesService.getScriptProperties().getProperty(EVAL_FUNCTION_URL_KEY);
  if (!evalUrl) {
    return {
      problem: "config",
      message: "Evaluation function URL is not configured. Set " +
        EVAL_FUNCTION_URL_KEY + " in Project Settings → Script Properties.",
    };
  }

  var blocks = extractDocBlocks_();
  if (!blocks.length) {
    return {
      problem: "no_translation",
      message: "Could not find an English/Spanish table in this document to evaluate.",
    };
  }

  var options = {
    method: "post",
    contentType: "application/json",
    headers: { Authorization: "Bearer " + ScriptApp.getIdentityToken() },
    payload: JSON.stringify(buildEvalPayload_(blocks, skipIfUnchanged)),
    muteHttpExceptions: true,
  };

  var response;
  try {
    response = UrlFetchApp.fetch(evalUrl, options);
  } catch (e) {
    return { problem: "eval_failed", message: "Could not reach the evaluation service: " + e.message };
  }

  var body = response.getContentText();
  var result;
  try {
    result = JSON.parse(body);
  } catch (e) {
    return { problem: "eval_failed", message: "Unexpected response: " + body.substring(0, 300) };
  }

  if (response.getResponseCode() !== HTTP_OK) {
    return { problem: "eval_failed", message: result.error || body.substring(0, 300) };
  }

  var succeeded = (result.evaluations || []).filter(function (e) { return !e.error; });
  if (!succeeded.length) {
    var firstError = (result.evaluations || [])[0];
    return {
      problem: "eval_failed",
      message: (firstError && firstError.error) || "The evaluation model returned no result.",
    };
  }

  // The eval function persisted the full result to Drive (tagged with this
  // doc's id). Return it for immediate rendering; the sidebar reads it back
  // from Drive on later opens. Nothing is stored in Document Properties.
  var data = compileEvalData_(succeeded);
  data.contentHash = hashBlocks_(blocks);
  data.stale = false;
  data.cached = result.cached === true;
  data.limitReached = result.limitReached === true;
  if (data.cached && result.evaluatedAt) data.timestamp = normalizeEvalTimestamp_(result.evaluatedAt);
  return data;
}


// ── Plain Language Eval ─────────────────────────────────────────────────

/**
 * Find the newest plain language eval file for the current document's source.
 * Reads sourceFileId from the translation JSON, then queries Drive for eval
 * files the plain-language-eval function tagged with that ID. A property query
 * (not folder + filename) so the lookup still works after the archive sweep
 * moves the eval file out of its original folder.
 * @returns {Object|null} Drive file metadata {id, name, modifiedTime}, or null
 */
function findLatestPlEvalFile_() {
  var json = getTranslationJson_();
  if (!json || !json.sourceFileId) return null;

  var query = "properties has { key='" + PL_EVAL_SOURCE_PROPERTY_KEY
    + "' and value='" + json.sourceFileId + "' } and trashed = false";

  try {
    var results = Drive.Files.list({
      q: query,
      fields: "files(id,name,modifiedTime)",
      orderBy: "modifiedTime desc",
      pageSize: 1,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      corpora: DRIVE_SEARCH_CORPORA,
    });
    return (results.files && results.files[0]) || null;
  } catch (e) {
    Logger.log("Could not query Drive for plain language eval: " + e.message);
    return null;
  }
}

/**
 * Load the plain language eval JSON for the current document. Uses the
 * SANDBOX_PL_EVAL_FILE_ID script property when set (preview/testing with an
 * untagged sample file); otherwise finds the file by its source property.
 * @returns {Object|null} Parsed eval JSON with _evalFileName and _evalModifiedTime, or null
 */
function getPlainLanguageEvalData() {
  var override = PropertiesService.getScriptProperties().getProperty(SANDBOX_PL_EVAL_FILE_ID_KEY);

  try {
    var evalFile = override
      ? Drive.Files.get(override, { fields: "id,name,modifiedTime", supportsAllDrives: true })
      : findLatestPlEvalFile_();
    if (!evalFile) return null;

    var content = Drive.Files.get(evalFile.id, {
      alt: "media",
      supportsAllDrives: true,
    });

    var parsed = typeof content === "string" ? JSON.parse(content) : content;
    parsed._evalFileName = evalFile.name;
    parsed._evalModifiedTime = evalFile.modifiedTime;
    return parsed;
  } catch (e) {
    Logger.log("Could not fetch plain language eval: " + e.message);
    return null;
  }
}

/**
 * Open the Plain Language Eval sidebar. Only available on translation docs.
 */
function showPlainLanguageEval() {
  var translationFileId = getTranslationFileId_();
  if (!translationFileId) {
    DocumentApp.getUi().alert(
      "Not a Translation Document",
      "This document does not have translation data associated with it.",
      DocumentApp.getUi().ButtonSet.OK
    );
    return;
  }

  var html = HtmlService.createHtmlOutputFromFile("PlainLanguageEvalSidebar")
    .setTitle("Plain Language Eval - English")
    .setWidth(340);
  DocumentApp.getUi().showSidebar(html);
}

// ── Menu and sidebar ─────────────────────────────────────────────────────

/**
 * Simple trigger — runs in AuthMode.NONE for published add-ons,
 * so it can only build menus (no Drive/Docs API calls).
 */
function onOpen(e) {
  DocumentApp.getUi()
    .createAddonMenu()
    .addItem("AI Suggestions - Spanish", "showReviewPanel")
    .addItem("Plain Language Eval - English", "showPlainLanguageEval")
    .addItem("Evaluate Translation", "showEvaluationPanel")
    .addItem("Submit Review", "submitReview")
    .addToUi();
}
/**
 * Open the AI Suggestions sidebar. Records the first-open timestamp
 * for time-to-approve tracking (only set once per document — persists
 * across reopens to measure total engagement time).
 */
function showReviewPanel() {
  var translationFileId = getTranslationFileId_();
  if (!translationFileId) {
    DocumentApp.getUi().alert(
      "Not a Translation Document",
      "This document does not have translation data associated with it.",
      DocumentApp.getUi().ButtonSet.OK
    );
    return;
  }

  var props = PropertiesService.getDocumentProperties();
  if (!props.getProperty(SIDEBAR_OPENED_AT_KEY)) {
    props.setProperty(SIDEBAR_OPENED_AT_KEY, new Date().toISOString());
  }

  clearAllHighlights();
  var html = HtmlService.createHtmlOutputFromFile("Sidebar")
    .setTitle("AI Suggestions - Spanish")
    .setWidth(340);
  DocumentApp.getUi().showSidebar(html);
}

function showEvaluationPanel() {
  if (!getTranslationFileId_()) {
    DocumentApp.getUi().alert(
      "Not a Translation Document",
      "This document does not have translation data associated with it.",
      DocumentApp.getUi().ButtonSet.OK
    );
    return;
  }

  var html = HtmlService.createHtmlOutputFromFile("Evaluationsidebar")
    .setTitle("Translation Evaluation")
    .setWidth(340);
  DocumentApp.getUi().showSidebar(html);
}


/**
 * Open a modal dialog showing a Google Drive preview of the source file.
 * @param {string} fileId - Drive file ID of the source document
 */
function showSourcePreview(fileId) {
  var file = Drive.Files.get(fileId, { fields: "name", supportsAllDrives: true });
  var title = file.name || "Source Document";
  var previewUrl = "https://drive.google.com/file/d/" + fileId + "/preview";
  var html = HtmlService.createHtmlOutput(
    '<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;}</style>'
    + '<iframe src="' + previewUrl + '" style="position:absolute;top:0;left:0;width:100%;height:100%;border:none;"></iframe>'
  )
    .setWidth(600)
    .setHeight(500);
  DocumentApp.getUi().showModelessDialog(html, title);
}

/**
 * Submit the reviewer's edits to the Capture Feedback Cloud Run function.
 * Gathers sidebar state (status, flagged, orphans) and the sidebar-open
 * timestamp, sends them along with the document ID, and displays the
 * result (number of terminology decisions captured).
 *
 * Authenticates with Cloud Run using an identity token from
 * ScriptApp.getIdentityToken().
 */
function submitReview() {
  var doc = DocumentApp.getActiveDocument();
  var ui = DocumentApp.getUi();

  var translationFileId = getTranslationFileId_();
  if (!translationFileId) {
    ui.alert(
      "Not a Translation Document",
      "This document does not have translation data associated with it.",
      ui.ButtonSet.OK
    );
    return;
  }

  var confirm = ui.alert(
    "Submit Review",
    "This will submit your edits as translation feedback. Continue?",
    ui.ButtonSet.YES_NO
  );

  if (confirm !== ui.Button.YES) return;

  var props = PropertiesService.getDocumentProperties();
  var rawChecks = props.getProperty(SIDEBAR_CHECKS_KEY);
  var sidebarChecks = rawChecks ? JSON.parse(rawChecks) : {};
  var sidebarOrphans = checkItemsExist();
  var sidebarOpenedAt = props.getProperty(SIDEBAR_OPENED_AT_KEY) || null;

  var captureFeedbackUrl = PropertiesService.getScriptProperties().getProperty("CAPTURE_FEEDBACK_FUNCTION_URL");
  if (!captureFeedbackUrl) {
    ui.alert("Configuration Error", "Capture feedback URL is not configured.", ui.ButtonSet.OK);
    return;
  }

  var token = ScriptApp.getIdentityToken();
  var options = {
    method: "post",
    contentType: "application/json",
    headers: { Authorization: "Bearer " + token },
    payload: JSON.stringify({
      documentId: doc.getId(),
      reviewerEmail: Session.getActiveUser().getEmail(),
      sidebarChecks: sidebarChecks,
      sidebarOrphans: sidebarOrphans,
      sidebarOpenedAt: sidebarOpenedAt,
    }),
    muteHttpExceptions: true,
  };

  var response;
  try {
    response = UrlFetchApp.fetch(captureFeedbackUrl, options);
  } catch (e) {
    ui.alert("Network Error", "Could not reach the feedback service: " + e.message, ui.ButtonSet.OK);
    return;
  }

  var result;
  try {
    result = JSON.parse(response.getContentText());
  } catch (e) {
    ui.alert("Error", "Unexpected response from feedback service:\n" + response.getContentText().substring(0, 500), ui.ButtonSet.OK);
    return;
  }

  if (response.getResponseCode() === HTTP_OK) {
    var msg = "Review submitted successfully. " + (result.decisions || []).length + " terminology decisions captured.";
    if (result.warnings && result.warnings.length) {
      msg += "\n\nWarnings:\n" + result.warnings.join("\n");
    }
    ui.alert(msg);
  } else {
    ui.alert("Error submitting review: " + response.getContentText());
  }
}
