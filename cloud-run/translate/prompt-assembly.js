const fs = require("fs");
const path = require("path");

const {
  loadDoc, loadDocById, loadSheetTable, loadSheetTableById, loadExtractionJson, loadStatutes,
} = require("./loaders");
const { logInputProblem, INPUT_GLOSSARY, INPUT_STATUTES } = require("./input-problems");
const { isTemporaryGoogleError } = require("./errors");

// The default translation prompt (a routing row without one, or no route)
const TRANSLATION_PROMPT_ENV_VAR = "TRANSLATION_PROMPT_DOC_ID";
// route.glossary when the routing row says N/A (no glossary)
const NO_GLOSSARY = "none";

// Asks the model whether the document is the kind of material its prompt doc
// (one per content type) is written for, e.g. a technical form submitted as a
// public flyer. The answer (metadata.document_fit in the schemas) is shown to
// reviewers above the review doc's table and recorded for metrics.
const DOCUMENT_FIT_INSTRUCTION =
  "Before translating, consider whether this document is the kind of material the instructions above " +
  "are written for. In metadata.document_fit, set matches to true if it is, or false if it is clearly " +
  "a different kind of document (for example a technical form, a legal notice or a long report) or a " +
  "poor fit for these instructions. If matches is false, write a one- or two-sentence note for the " +
  "reviewer, in plain language, saying what the document is and why it doesn't fit; otherwise leave " +
  "the note empty. Translate the whole document either way.";
// With a route, fit is judged against what the routing-sheet row says it's for
// (program, content type, audience, Fit Description) rather than the prompt's
// wording: one prompt can serve several programs (e.g. the flyer prompt, written
// for FAMLI's workers, also serves child support's parents).
const ROUTE_FIT_INSTRUCTION =
  "Before translating, consider whether this document is the kind of material described above. " +
  "In metadata.document_fit, set matches to true if it is, or false if it is clearly a different kind " +
  "of document (for example a technical form, a legal notice or a long report) or for a different " +
  "program or audience. If matches is false, write a one- or two-sentence note for the reviewer, in " +
  "plain language, saying what the document is and why it doesn't fit; otherwise leave the note empty. " +
  "Translate the whole document either way.";
// Routing-sheet audiences that mean "not specific": left out of the fit check
const UNSPECIFIED_AUDIENCES = new Set(["default", "general"]);
const CHARS_PER_TOKEN_ESTIMATE = 4;
const PDF_EXTRACTION_CONTEXT = fs.readFileSync(
  path.join(__dirname, "extraction-context.md"),
  "utf-8"
);
const TEXT_EXTRACTION_CONTEXT =
  "The content below is structured text from a document. " +
  "Each block contains a paragraph. Translate blocks where " +
  '"translate" is true. Preserve block IDs in your response.';
const DEFAULT_GLOSSARY_SHEET_TAB = "FAMLI Spanish Glossary";
const GLOSSARY_SHEET_COLUMNS = "A:I";

/**
 * Column headers in the FAMLI Glossary sheet, mapped to the keys returned
 * by loadSheetTable() (which lowercases and trims headers).
 */
const GLOSSARY_COLUMNS = {
  ENGLISH_TERM: "english term",
  ACRONYM: "acronym or abbreviation",
  APPROVED_SPANISH: "approved spanish",
  FORBIDDEN_TERMS: "forbidden terms",
  DEFINITION: "definition/context",
  EXAMPLE_ENGLISH: "example english",
  EXAMPLE_SPANISH: "example spanish",
  NOTES: "notes",
  STATUS: "status",
};

// Columns formatGlossaryEntry reads. A missing one means that field silently
// drops out of every entry (or, for English Term, every entry drops out).
const GLOSSARY_COLUMNS_USED = Object.values(GLOSSARY_COLUMNS).filter(
  (column) => column !== GLOSSARY_COLUMNS.STATUS
);

/**
 * Format a single glossary entry into a readable block for the LLM.
 * Only includes fields that have values.
 */
function formatGlossaryEntry(row) {
  const term = row[GLOSSARY_COLUMNS.ENGLISH_TERM] || "";
  if (!term) return null;

  const parts = [term];

  const acronym = row[GLOSSARY_COLUMNS.ACRONYM];
  if (acronym) {
    parts[0] += ` (${acronym})`;
  }

  const approved = row[GLOSSARY_COLUMNS.APPROVED_SPANISH];
  if (approved) {
    parts.push(`  Approved Spanish: ${approved}`);
  }

  const forbidden = row[GLOSSARY_COLUMNS.FORBIDDEN_TERMS];
  if (forbidden) {
    parts.push(`  Forbidden: ${forbidden}`);
  }

  const definition = row[GLOSSARY_COLUMNS.DEFINITION];
  if (definition) {
    parts.push(`  Definition: ${definition}`);
  }

  const exEnglish = row[GLOSSARY_COLUMNS.EXAMPLE_ENGLISH];
  const exSpanish = row[GLOSSARY_COLUMNS.EXAMPLE_SPANISH];
  if (exEnglish && exSpanish) {
    parts.push(`  Example: "${exEnglish}" → "${exSpanish}"`);
  }

  const notes = row[GLOSSARY_COLUMNS.NOTES];
  if (notes) {
    parts.push(`  Notes: ${notes}`);
  }

  return parts.join("\n");
}

/**
 * Format statute entries into a single text block with section-level XML tags.
 */
function formatStatutes(statutes) {
  if (!statutes?.length) {
    return "";
  }

  return statutes
    .map((s) => `<statute section="${s.section}">\n${s.body}\n</statute>`)
    .join("\n\n");
}

/**
 * Format glossary rows into a text block for inclusion in the translation prompt.
 * Returns an empty string if the glossary is empty or has no valid entries.
 */
function formatGlossary(glossaryRows) {
  if (!glossaryRows?.length) {
    return "";
  }

  return glossaryRows
    .map(formatGlossaryEntry)
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Build the glossary prompt section from a loaded sheet table, with counts of
 * what actually made it in.
 *
 * @param {{headers: string[], rows: Object[]}} table - From loadSheetTable
 * @returns {{text: string, included: number, withForbidden: number,
 *            skippedRows: number, missingColumns: string[]}}
 *   included: entries in the prompt; withForbidden: of those, entries with
 *   forbidden terms; skippedRows: non-blank rows dropped for having no English
 *   term; missingColumns: expected headers not found in row 1
 */
function buildGlossary({ headers, rows }) {
  const normalizedHeaders = headers.map((h) => h.toLowerCase());
  const missingColumns = GLOSSARY_COLUMNS_USED.filter(
    (column) => !normalizedHeaders.includes(column)
  );

  const hasTerm = (row) => Boolean(row[GLOSSARY_COLUMNS.ENGLISH_TERM]);
  const entries = rows.map(formatGlossaryEntry).filter(Boolean);
  const withForbidden = rows.filter(
    (row) => hasTerm(row) && row[GLOSSARY_COLUMNS.FORBIDDEN_TERMS]
  ).length;
  const skippedRows = rows.filter(
    (row) => !hasTerm(row) && Object.values(row).some(Boolean)
  ).length;

  return {
    text: entries.join("\n\n"),
    included: entries.length,
    withForbidden,
    skippedRows,
    missingColumns,
  };
}

const EMPTY_GLOSSARY = { text: "", included: 0, withForbidden: 0 };

/**
 * Load the default glossary (GLOSSARY_SHEET_ID, GLOSSARY_SHEET_TAB) and log
 * what was included, or an input problem if the sheet can't be read, its
 * header row isn't as expected, or no entries made it into the prompt. Never
 * throws: translation proceeds without a glossary.
 *
 * @returns {Promise<{text: string, included: number, withForbidden: number}>}
 */
async function loadGlossary() {
  const tab = process.env.GLOSSARY_SHEET_TAB || DEFAULT_GLOSSARY_SHEET_TAB;
  console.log(`Loading glossary ("${tab}" tab)...`);

  let table;
  try {
    table = await loadSheetTable("GLOSSARY_SHEET_ID", `${tab}!${GLOSSARY_SHEET_COLUMNS}`);
  } catch (err) {
    logInputProblem(INPUT_GLOSSARY, `could not load the "${tab}" tab: ${err.message}`);
    return EMPTY_GLOSSARY;
  }
  return checkedGlossary(table, tab);
}

/**
 * A routing row's glossary: the listed tabs of its spreadsheet (or the first
 * tab), each read and checked like the default, combined in order.
 *
 * @param {{sheetId: string, tabs: string[]}} glossary - route.glossary
 * @throws if a tab can't be read (the caller falls back to the default glossary)
 */
async function loadRouteGlossary({ sheetId, tabs }) {
  const ranges = tabs.length
    // Quoted, so any tab name works in A1 notation ('' is an escaped ')
    ? tabs.map((tab) => ({ label: tab, range: `'${tab.replace(/'/g, "''")}'!${GLOSSARY_SHEET_COLUMNS}` }))
    : [{ label: "first tab", range: GLOSSARY_SHEET_COLUMNS }];
  console.log(`Loading the route's glossary (${sheetId}: ${ranges.map((r) => r.label).join(", ")})...`);
  const parts = [];
  for (const { label, range } of ranges) {
    parts.push(checkedGlossary(await loadSheetTableById(sheetId, range), label));
  }
  return {
    text: parts.map((p) => p.text).filter(Boolean).join("\n\n"),
    included: parts.reduce((sum, p) => sum + p.included, 0),
    withForbidden: parts.reduce((sum, p) => sum + p.withForbidden, 0),
  };
}

/**
 * Build one glossary tab's prompt text, logging input problems (wrong headers,
 * nothing included) and what was included.
 */
function checkedGlossary(table, tab) {
  const glossary = buildGlossary(table);

  if (glossary.missingColumns.length) {
    logInputProblem(
      INPUT_GLOSSARY,
      `the "${tab}" tab is missing expected columns: ${glossary.missingColumns.join(", ")}. ` +
        "Row 1 must be the header row, with these exact column names.",
      { missing_columns: glossary.missingColumns, found_headers: table.headers }
    );
  }

  if (!glossary.included) {
    logInputProblem(
      INPUT_GLOSSARY,
      `no glossary entries were included in the prompt (${table.rows.length} rows read from the "${tab}" tab)`,
      { rows_read: table.rows.length }
    );
  }

  console.log(
    `Glossary: ${glossary.included} entries included in the prompt ` +
      `(${glossary.withForbidden} with forbidden terms; ` +
      `${glossary.skippedRows} rows skipped with no English term; ` +
      `${table.rows.length} rows read)`
  );
  return glossary;
}

/**
 * Load the statute files and format them for the prompt, logging an input
 * problem if they can't be read or none are found (e.g. STATUTES_GCS_BUCKET
 * unset, wrong STATUTES_GCS_PREFIX, files moved). Never throws: translation
 * proceeds without statutes.
 *
 * @returns {Promise<string>} The statutes prompt section, or "" if none loaded
 */
async function loadStatutesText() {
  const location = {
    statutes_bucket: process.env.STATUTES_GCS_BUCKET || "(not set)",
    statutes_prefix: process.env.STATUTES_GCS_PREFIX || "(default)",
  };
  console.log("Loading statutes...");

  let statutes;
  try {
    statutes = await loadStatutes();
  } catch (err) {
    logInputProblem(INPUT_STATUTES, `could not load statute files: ${err.message}`, location);
    return "";
  }

  if (!statutes.length) {
    logInputProblem(
      INPUT_STATUTES,
      "no statute files found, so none were included in the prompt. " +
        "Check STATUTES_GCS_BUCKET and STATUTES_GCS_PREFIX, and that the files are in the bucket.",
      location
    );
    return "";
  }

  console.log(`Statutes: ${statutes.length} sections included in the prompt`);
  return formatStatutes(statutes);
}

/**
 * The document-fit instruction: with a route that says what it's for, judged
 * against that (program, content type, audience, Fit Description); otherwise
 * against the prompt's own wording (DOCUMENT_FIT_INSTRUCTION).
 * @param {Object|null} route
 * @returns {string}
 */
function documentFitInstruction(route) {
  const audience = route?.audience && !UNSPECIFIED_AUDIENCES.has(route.audience.trim().toLowerCase())
    ? route.audience.trim()
    : "";
  const setup = [
    ["program", route?.program],
    ["content type", route?.contentType],
    ["audience", audience],
  ].filter(([, value]) => value && String(value).trim())
    .map(([label, value]) => `${label}: ${String(value).trim()}`);
  const description = (route?.fitDescription || "").trim();
  if (!setup.length && !description) return DOCUMENT_FIT_INSTRUCTION;

  const parts = [];
  if (setup.length) parts.push(`This document was submitted for ${setup.join(", ")}.`);
  if (description) parts.push(`Documents that belong here: ${description}`);
  return `${parts.join(" ")}\n${ROUTE_FIT_INSTRUCTION}`;
}

/**
 * The translation prompt: the route's doc, or the default
 * (TRANSLATION_PROMPT_DOC_ID) if there's no route, the route has none, or its
 * doc can't be read (noted in fallbacks). A temporary Google error rethrows
 * (worth a Pub/Sub retry, like the default prompt's); so does the default failing.
 * @returns {Promise<{text: string, docId: string}>} The prompt, and the doc it came
 *   from (saved in the translation JSON for the add-on's "View prompt" link)
 */
async function loadTranslationPrompt(route, fallbacks) {
  const docId = route?.translationPrompt?.docId;
  if (docId) {
    try {
      console.log("Loading the route's translation prompt (%s)...", docId);
      return { text: await loadDocById(docId), docId };
    } catch (err) {
      if (isTemporaryGoogleError(err)) throw err;
      fallbacks.push(`The route's translation prompt (${docId}) couldn't be read (${err.message}); ` +
        `used the default (${TRANSLATION_PROMPT_ENV_VAR}).`);
    }
  } else if (route) {
    fallbacks.push(`The route has no translation prompt; used the default (${TRANSLATION_PROMPT_ENV_VAR}).`);
  }
  console.log("Loading base prompt from Google Doc (%s)...", TRANSLATION_PROMPT_ENV_VAR);
  return { text: await loadDoc(TRANSLATION_PROMPT_ENV_VAR), docId: process.env[TRANSLATION_PROMPT_ENV_VAR] };
}

/**
 * The glossary: none if the route says N/A; the route's glossary; else the
 * default (no route, the route has none, or its glossary can't be read: noted
 * in fallbacks). A temporary Google error rethrows.
 */
async function loadGlossaryForRoute(route, fallbacks) {
  const glossary = route?.glossary;
  if (glossary === NO_GLOSSARY) {
    console.log("No glossary (the route says N/A)");
    return EMPTY_GLOSSARY;
  }
  if (glossary?.sheetId) {
    try {
      return await loadRouteGlossary({ sheetId: glossary.sheetId, tabs: glossary.tabs || [] });
    } catch (err) {
      if (isTemporaryGoogleError(err)) throw err;
      fallbacks.push(`The route's glossary (${glossary.sheetId}) couldn't be read (${err.message}); ` +
        "used the default glossary.");
    }
  } else if (route) {
    fallbacks.push("The route has no glossary; used the default glossary.");
  }
  return loadGlossary();
}

/**
 * Load all inputs and assemble the full translation prompt.
 *
 * Loads the extraction JSON from Drive, then the base prompt (Google Doc) and
 * glossary (Google Sheets) the extraction's route names (a routing-sheet row,
 * saved by Extract), or the defaults, and combines them into:
 *   1. Base prompt (with content placeholder stripped)
 *   2. Extraction context (explains the JSON structure to the LLM)
 *   3. Extraction JSON (full structured output from the extract function)
 *   4. Glossary (terminology reference with approved translations and constraints)
 *   5. Statutes (when the route says so; with no route, when includeStatutes)
 *   6. Document fit instruction (against the route's description, if any)
 *
 * @returns {Promise<Object>} prompt pieces, plus route (or null) and
 *   routeFallbacks (what fell back to defaults and why), for the translation JSON,
 *   and translationPromptDocId (the prompt doc actually used)
 */
async function buildTranslationPrompt(extractionFileId, { includeStatutes = true } = {}) {
  console.log("Loading extraction JSON...");
  const extractionJson = await loadExtractionJson(extractionFileId);
  const route = extractionJson.route || null;
  if (route) console.log("Route: %s", route.path);

  const fallbacks = [];
  const { text: basePrompt, docId: translationPromptDocId } = await loadTranslationPrompt(route, fallbacks);

  const glossary = await loadGlossaryForRoute(route, fallbacks);
  const glossaryText = glossary.text;

  // route.statutes null (not YES / NO in the sheet) means the default, like no route
  const statutesIncluded = typeof route?.statutes === "boolean" ? route.statutes : includeStatutes;
  const statutesText = statutesIncluded ? await loadStatutesText() : "";
  fallbacks.forEach((fallback) => console.warn(`Route ${route?.path}: ${fallback}`));

  const promptBase = basePrompt.trimEnd();

  const extractionContext = extractionJson.sourceType === "text"
    ? TEXT_EXTRACTION_CONTEXT
    : PDF_EXTRACTION_CONTEXT;

  const extractionStr = JSON.stringify(extractionJson, null, 2);
  const fitInstruction = documentFitInstruction(route);

  // Same prompt for any subset of the extraction's blocks (used for chunking):
  // only the <extraction> section changes.
  const assemble = (extractionText) => {
    let text = promptBase;
    text += `\n\n<extraction_context>\n${extractionContext}</extraction_context>`;
    text += `\n\n<extraction>\n${extractionText}\n</extraction>`;
    if (glossaryText) {
      text += `\n\n<glossary>\n${glossaryText}\n</glossary>`;
    }
    if (statutesText) {
      text += `\n\n<statutes>\n${statutesText}\n</statutes>`;
    }
    text += `\n\n<document_fit>\n${fitInstruction}\n</document_fit>`;
    return text;
  };
  const prompt = assemble(extractionStr);
  const promptForBlocks = (blocks) => assemble(JSON.stringify({ ...extractionJson, blocks }, null, 2));

  const promptTokenEstimate = Math.ceil(promptBase.length / CHARS_PER_TOKEN_ESTIMATE);
  const extractionTokenEstimate = Math.ceil(extractionStr.length / CHARS_PER_TOKEN_ESTIMATE);
  const glossaryTokenEstimate = glossaryText
    ? Math.ceil(glossaryText.length / CHARS_PER_TOKEN_ESTIMATE)
    : 0;
  const statutesTokenEstimate = statutesText
    ? Math.ceil(statutesText.length / CHARS_PER_TOKEN_ESTIMATE)
    : 0;

  // Blocks the model must return; used to reject partial translations
  const expectedBlockIds = (extractionJson.blocks || [])
    .filter((b) => b.translate !== false)
    .map((b) => b.id);

  const promptMetrics = {
    translatable_blocks: expectedBlockIds.length,
    prompt_template_tokens: promptTokenEstimate,
    extraction_tokens: extractionTokenEstimate,
    glossary_tokens: glossaryTokenEstimate,
    glossary_entries: glossary.included,
    glossary_entries_with_forbidden: glossary.withForbidden,
    statutes_tokens: statutesTokenEstimate,
    total_prompt_chars: prompt.length,
  };

  console.log(`Prompt assembled (${prompt.length} chars)`);
  return {
    prompt,
    promptMetrics,
    expectedBlockIds,
    extractionBlocks: extractionJson.blocks || [],
    promptForBlocks,
    // Size check result from Extract (pages, blocks, green/yellow), if it ran
    extractionSize: extractionJson.size || null,
    route,
    routeFallbacks: fallbacks,
    statutesIncluded,
    translationPromptDocId,
  };
}

module.exports = {
  DOCUMENT_FIT_INSTRUCTION,
  ROUTE_FIT_INSTRUCTION,
  documentFitInstruction,
  GLOSSARY_COLUMNS,
  DEFAULT_GLOSSARY_SHEET_TAB,
  GLOSSARY_SHEET_COLUMNS,
  formatGlossaryEntry,
  formatGlossary,
  buildGlossary,
  formatStatutes,
  buildTranslationPrompt,
};
