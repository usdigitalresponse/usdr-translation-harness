// -----------------------------------------------------------------------------
// Routing sheet: which input folders to watch, and which prompts, glossary,
// rubric and output folder each one uses.
//
// The routing spreadsheet (ROUTING_SHEET_ID) has a "Routing (admin)" tab,
// edited by maintainers: one row per input folder, with links to the docs,
// glossary and folders that row uses (the front door's Start tab reads the
// same rows to link translators to the right folder). Columns are found by
// header name (case and spacing don't matter), so maintainers can reorder
// them or add their own.
//
// The Orchestrator resolves each row into a "route" once per run and sends it
// with the file, so every service uses the same settings for that file even if
// the sheet is edited while it's in flight. Route shape:
//   {
//     path, program, language, contentType, audience, fitDescription,
//     statutes,                         // true / false (blank = false); null = the service's default
//     extractionPrompt: { docId } | null,
//     translationPrompt: { docId } | null,
//     rubric: { docId } | null,
//     glossary: { sheetId, tabs: [] } | "none" | null,   // tabs [] = first tab; "none" = N/A
//     inputFolderId,
//     outputFolderId,                   // null = the service's default
//     warnings: [],                     // what fell back to defaults, and why
//   }
// null means "use the service's default" (today's env-var setting): a broken
// or empty cell falls back with a warning rather than stopping the row. Better
// a translation (the document fit check flags a poor match) than files stuck
// on a routing-sheet mistake. Only what can't fall back stops a row: see
// parseRoutingSheet_.
// -----------------------------------------------------------------------------

var ROUTING_TAB_NAME = "Routing (admin)";

var ROUTING_HEADERS = {
  PATH: "Folder Path",
  PROGRAM: "Program",
  LANGUAGE: "Language",
  CONTENT_TYPE: "Content Type",
  AUDIENCE: "Audience",
  EXTRACTION_PROMPT: "Extraction Prompt",
  TRANSLATION_PROMPT: "Translation Prompt",
  RUBRIC: "Rubric",
  GLOSSARY: "Glossary",
  GLOSSARY_TABS: "Glossary Tabs",
  STATUTES: "Statutes",
  FIT_DESCRIPTION: "Fit Description",
  ACTIVE: "Active",
  INPUT: "Input",
  OUTPUT: "Output",
};
// Optional columns: blank or missing → the defaults below
var OPTIONAL_ROUTING_HEADERS = [
  ROUTING_HEADERS.LANGUAGE, ROUTING_HEADERS.CONTENT_TYPE, ROUTING_HEADERS.AUDIENCE,
  ROUTING_HEADERS.GLOSSARY_TABS, ROUTING_HEADERS.STATUTES, ROUTING_HEADERS.FIT_DESCRIPTION,
];

// Only Spanish is supported today: the prompts, schemas and review doc assume it
var SUPPORTED_LANGUAGES = ["spanish"];
var DEFAULT_LANGUAGE = "Spanish";
var YES = "yes";
var NO = "no";
// Glossary cell values meaning "translate without a glossary"
var NO_GLOSSARY_VALUES = ["n/a", "none"];
// route.glossary for those
var NO_GLOSSARY = "none";
// Glossary Tabs: several tabs of the same glossary spreadsheet, combined
var GLOSSARY_TAB_SEPARATOR = ",";

// Links: a folder, document or spreadsheet URL, or a bare Drive ID
var DRIVE_FOLDER_LINK = /\/folders\/([A-Za-z0-9_-]+)/;
var DOCUMENT_LINK = /\/document\/d\/([A-Za-z0-9_-]+)/;
var SPREADSHEET_LINK = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/;
var BARE_DRIVE_ID = /^[A-Za-z0-9_-]{20,}$/;

/** Lowercase, trim and collapse spaces, for matching headers and values. */
function normalize_(value) {
  return String(value == null ? "" : value).trim().replace(/\s+/g, " ").toLowerCase();
}

function cellText_(value) {
  return String(value == null ? "" : value).trim();
}

/**
 * Map each expected header to its column index in a header row.
 *
 * @param {Array} headerRow - Row 1 of a tab
 * @param {Object} headers - { KEY: "Header name" }
 * @param {string[]} optional - Header names that may be missing
 * @returns {{ columns: Object, missing: string[] }} columns maps header name → index
 */
function findColumns_(headerRow, headers, optional) {
  var normalized = (headerRow || []).map(normalize_);
  var columns = {};
  var missing = [];
  Object.keys(headers).forEach(function (key) {
    var name = headers[key];
    var index = normalized.indexOf(normalize_(name));
    if (index >= 0) columns[name] = index;
    else if (optional.indexOf(name) < 0) missing.push(name);
  });
  return { columns: columns, missing: missing };
}

/**
 * The Drive ID in a link, or the value itself if it's a bare ID.
 *
 * @param {string} value - A cell's text
 * @param {RegExp} pattern - The link shape expected (folder, document, spreadsheet)
 * @returns {string|null} The ID, or null if the value isn't that kind of link
 */
function parseDriveId_(value, pattern) {
  var text = cellText_(value);
  var match = text.match(pattern);
  if (match) return match[1];
  return BARE_DRIVE_ID.test(text) ? text : null;
}

/**
 * The tab's cells with links resolved: a cell whose text is a link ("PDF
 * Extraction Prompt" linked to the doc) becomes the link's URL, so maintainers
 * can use readable link text; other cells keep their value.
 *
 * @param {Array<Array>} values - From Range.getValues
 * @param {Array<Array>} richTextValues - From Range.getRichTextValues (a cell
 *   can be null, e.g. a number); RichTextValue.getLinkUrl gives the whole
 *   cell's link, or null if it has none (or only part of the text is linked)
 * @returns {Array<Array>} Same shape as values
 */
function withLinkUrls_(values, richTextValues) {
  return values.map(function (row, r) {
    return row.map(function (value, c) {
      var rich = richTextValues && richTextValues[r] && richTextValues[r][c];
      var url = rich && rich.getLinkUrl();
      return url || value;
    });
  });
}

/**
 * Resolve the routing tab into routes.
 *
 * Pure: takes the tab's values (as from Range.getValues), touches no Google
 * service. Rows whose Active isn't YES are skipped.
 *
 * Only three things stop a row (it's left out of routes and listed in
 * rowProblems, with its input folder when it could be read, so the watcher can
 * report that folder's waiting files): an empty or broken Input link (there's
 * no folder to watch), an input folder shared by two active rows (a file there
 * could belong to either), and an unsupported language (a Spanish translation
 * of a Chinese request would be wrong). Anything else that's empty or broken
 * falls back to the service's default, listed in the route's warnings.
 *
 * @param {Array<Array>} routingRows - All rows of the routing tab, header first
 * @returns {{ routes: Object[], rowProblems: Object[], fatalProblems: string[] }}
 *   routes: see the shape above (each with its warnings).
 *   rowProblems: { rowNumber, path, inputFolderId, messages }.
 *   fatalProblems: the tab itself can't be used (missing columns): no routes at all.
 */
function parseRoutingSheet_(routingRows) {
  var routes = [];
  var rowProblems = [];
  var fatalProblems = [];

  var found = findColumns_((routingRows || [])[0], ROUTING_HEADERS, OPTIONAL_ROUTING_HEADERS);
  if (found.missing.length) {
    fatalProblems.push(ROUTING_TAB_NAME + " is missing columns: " + found.missing.join(", "));
    return { routes: routes, rowProblems: rowProblems, fatalProblems: fatalProblems };
  }
  var col = found.columns;
  var get = function (row, header) {
    return col[header] === undefined ? "" : cellText_(row[col[header]]);
  };

  var has = function (header) { return col[header] !== undefined; };

  var candidates = [];
  for (var i = 1; i < routingRows.length; i++) {
    var row = routingRows[i];
    if (normalize_(get(row, ROUTING_HEADERS.ACTIVE)) !== YES) continue;
    // An active row with no Folder Path but an Input is still watched (the
    // path is only a label), under a placeholder label, with a warning
    var path = get(row, ROUTING_HEADERS.PATH);
    if (!path && !get(row, ROUTING_HEADERS.INPUT)) continue;
    // i + 1: the sheet's own row number (rows[0] is the header, row 1)
    candidates.push(resolveRow_(row, get, has, path, i + 1));
  }

  markDuplicates_(candidates, function (c) { return c.inputFolderId; }, function (c) { return c.problems; },
    "Input folder is used by more than one active row (a file there could belong to either)");
  // Folder Path is only a label (and the Start tab's key), so a duplicate just warns
  markDuplicates_(candidates, function (c) { return normalize_(c.path); }, function (c) { return c.route.warnings; },
    "Folder Path is used by more than one active row (the front door's Start tab finds only the first)");

  candidates.forEach(function (c) {
    if (c.problems.length) {
      rowProblems.push({ rowNumber: c.rowNumber, path: c.path, inputFolderId: c.inputFolderId, messages: c.problems });
    } else {
      routes.push(c.route);
    }
  });
  return { routes: routes, rowProblems: rowProblems, fatalProblems: fatalProblems };
}

/**
 * Resolve one active routing row.
 *
 * @returns {{ rowNumber, path, inputFolderId, route, problems: string[] }}
 *   problems stop the row; route.warnings list what fell back to defaults
 */
function resolveRow_(row, get, has, path, rowNumber) {
  var problems = [];
  var warnings = [];
  if (!path) {
    path = ROUTING_TAB_NAME + " row " + rowNumber;
    warnings.push("Folder Path is empty; using \"" + path + "\" as its label");
  }
  var DEFAULT = "; using the default";
  // The Drive ID in one of the row's link cells, or null with a message (into
  // the given list) if it's missing or the wrong kind
  var link = function (header, pattern, kind, messages, suffix) {
    var text = get(row, header);
    if (!text) { messages.push(header + " is empty" + suffix); return null; }
    var id = parseDriveId_(text, pattern);
    if (!id) messages.push(header + " isn't a " + kind + " link" + suffix);
    return id;
  };
  var doc = function (header) {
    var id = link(header, DOCUMENT_LINK, "Google Doc", warnings, DEFAULT);
    return id ? { docId: id } : null;
  };

  var inputFolderId = link(ROUTING_HEADERS.INPUT, DRIVE_FOLDER_LINK, "Drive folder", problems, "");
  var outputFolderId = link(ROUTING_HEADERS.OUTPUT, DRIVE_FOLDER_LINK, "Drive folder", warnings, DEFAULT);
  var extractionPrompt = doc(ROUTING_HEADERS.EXTRACTION_PROMPT);
  var translationPrompt = doc(ROUTING_HEADERS.TRANSLATION_PROMPT);
  var rubric = doc(ROUTING_HEADERS.RUBRIC);

  var glossary = null;
  if (NO_GLOSSARY_VALUES.indexOf(normalize_(get(row, ROUTING_HEADERS.GLOSSARY))) >= 0) {
    glossary = NO_GLOSSARY;
  } else {
    var sheetId = link(ROUTING_HEADERS.GLOSSARY, SPREADSHEET_LINK, "spreadsheet", warnings,
      DEFAULT + " (use N/A for no glossary)");
    var tabs = get(row, ROUTING_HEADERS.GLOSSARY_TABS).split(GLOSSARY_TAB_SEPARATOR)
      .map(cellText_).filter(Boolean);
    if (sheetId) glossary = { sheetId: sheetId, tabs: tabs };
  }

  var language = get(row, ROUTING_HEADERS.LANGUAGE) || DEFAULT_LANGUAGE;
  if (SUPPORTED_LANGUAGES.indexOf(normalize_(language)) < 0) {
    problems.push("Language \"" + language + "\" isn't supported yet (only " + DEFAULT_LANGUAGE + ")");
  }

  // Blank cell = NO; no Statutes column at all = the service's default (null),
  // so a sheet without the column doesn't silently turn statutes off
  var statutesText = normalize_(get(row, ROUTING_HEADERS.STATUTES));
  var statutes = !has(ROUTING_HEADERS.STATUTES) ? null
    : statutesText === YES ? true : (!statutesText || statutesText === NO) ? false : null;
  if (statutes === null) {
    warnings.push("Statutes should be YES or NO, not \"" + get(row, ROUTING_HEADERS.STATUTES) + "\"" + DEFAULT);
  }

  return {
    rowNumber: rowNumber,
    path: path,
    inputFolderId: inputFolderId,
    problems: problems,
    route: {
      path: path,
      program: get(row, ROUTING_HEADERS.PROGRAM),
      language: language,
      contentType: get(row, ROUTING_HEADERS.CONTENT_TYPE),
      audience: get(row, ROUTING_HEADERS.AUDIENCE),
      fitDescription: get(row, ROUTING_HEADERS.FIT_DESCRIPTION),
      statutes: statutes,
      extractionPrompt: extractionPrompt,
      translationPrompt: translationPrompt,
      rubric: rubric,
      glossary: glossary,
      inputFolderId: inputFolderId,
      outputFolderId: outputFolderId,
      warnings: warnings,
    },
  };
}

/**
 * Add a message to every candidate sharing a key with another (null keys
 * skipped), in the list listOf(candidate) returns.
 */
function markDuplicates_(candidates, keyOf, listOf, message) {
  var counts = {};
  candidates.forEach(function (c) {
    var key = keyOf(c);
    if (key) counts[key] = (counts[key] || 0) + 1;
  });
  candidates.forEach(function (c) {
    var key = keyOf(c);
    if (key && counts[key] > 1) listOf(c).push(message);
  });
}

// Node: the health check reads the same sheet with the same rules, from an
// identical copy of this file (cloud-run/health-check/routing.js, kept equal by
// a test). Apps Script has no `module`, so this does nothing there.
if (typeof module !== "undefined") {
  module.exports = { parseRoutingSheet_, ROUTING_TAB_NAME, ROUTING_HEADERS, NO_GLOSSARY };
}
