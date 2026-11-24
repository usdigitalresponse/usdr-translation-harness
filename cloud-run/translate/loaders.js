const fs = require("fs");
const path = require("path");

const { google } = require("googleapis");
const { Storage } = require("@google-cloud/storage");
const { logInputProblem, INPUT_MODEL_CONFIG, INPUT_SETTINGS } = require("./input-problems");
const { ModelConfigError, MissingSettingError } = require("./errors");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });

const FIXTURES_DIR = path.join(__dirname, "fixtures");
// The whole Config tab: columns are matched by header name, so their order
// (and any added columns, like the optional effort) doesn't matter
const MODEL_CONFIG_SHEET_RANGE = "Config";
const ACTIVE_YES = "YES";
const MIN_SHEET_ROWS = 2;
const COL_ACTIVE = "active";
const COL_PROVIDER = "provider";
const COL_ROLE = "role";
const COL_MODEL = "model";
// Columns every service needs to pick its models; a missing one means no model
// matches, or a model is called with a blank name or provider
const REQUIRED_CONFIG_COLUMNS = [COL_ROLE, COL_PROVIDER, COL_MODEL, COL_ACTIVE];
const PROCESSING_LOG_TAB_NAME = "ProcessingLog";
const PROCESSING_LOG_COLUMNS = "A:L";

// https://developers.google.com/docs/api/reference/rest
const DOCS_API_VERSION = "v1";
// https://developers.google.com/sheets/api/reference/rest
const SHEETS_API_VERSION = "v4";
// https://developers.google.com/drive/api/reference/rest/v3
const DRIVE_API_VERSION = "v3";

/**
 * Parse sheet rows into an array of objects keyed by the header row values.
 * Lowercases and trims header names. Returns [] if there are fewer than
 * MIN_SHEET_ROWS (i.e. no data rows beyond the header).
 */
function parseSheetRows(rows) {
  if (rows.length < MIN_SHEET_ROWS) {
    return [];
  }

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  return rows.slice(1).map((row) => {
    const entry = {};
    headers.forEach((header, i) => {
      entry[header] = i < row.length ? row[i].trim() : "";
    });
    return entry;
  });
}

/**
 * Load the text content of a Google Doc identified by the given env var.
 * Used for loading the translation prompt.
 */
async function loadDoc(envVar) {
  const docId = process.env[envVar];
  if (!docId) {
    throw new MissingSettingError(envVar);
  }
  return loadDocById(docId);
}

/**
 * Text of a Google Doc's first tab (e.g. a routing row's translation prompt).
 * Other tabs aren't read: documents.get without includeTabsContent returns the first.
 */
async function loadDocById(docId) {
  const auth = new google.auth.GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/documents.readonly"],
  });
  const docs = google.docs({ version: DOCS_API_VERSION, auth });
  const { data } = await docs.documents.get({ documentId: docId });

  let text = "";
  for (const element of data.body?.content || []) {
    const paragraph = element.paragraph;
    if (!paragraph) continue;
    for (const run of paragraph.elements || []) {
      if (run.textRun) {
        text += run.textRun.content;
      }
    }
  }
  return text;
}

/**
 * Load a table from a Google Sheet identified by the given env var.
 * Used for loading the glossary. Row 1 of the range is treated as the header row.
 *
 * @returns {Promise<{headers: string[], rows: Object[]}>} The header row as written
 *   (trimmed), so callers can check it, and the data rows as objects keyed by
 *   lowercased header (see parseSheetRows)
 */
async function loadSheetTable(envVar, range) {
  const sheetId = process.env[envVar];
  if (!sheetId) {
    throw new MissingSettingError(envVar);
  }
  return loadSheetTableById(sheetId, range);
}

/**
 * Same as loadSheetTable, for a spreadsheet ID (e.g. a routing row's glossary).
 * A range with no tab name ("A:I") reads the first tab.
 */
async function loadSheetTableById(sheetId, range) {
  const auth = new google.auth.GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });
  const sheets = google.sheets({ version: SHEETS_API_VERSION, auth });
  const { data } = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range,
  });

  const values = data.values || [];
  return {
    headers: (values[0] || []).map((h) => h.trim()),
    rows: parseSheetRows(values),
  };
}

/**
 * Log a Model Config problem and return an Error to throw. Config problems stop
 * the run (there's no model to call), so callers throw; the structured log
 * carries the input_problem field for alerting.
 */
function configProblem(detail, fields = {}) {
  logInputProblem(INPUT_MODEL_CONFIG, detail, fields);
  return new ModelConfigError(`Model Config problem: ${detail}`);
}

/**
 * Load model config from the Google Sheet, or fall back to a local fixture.
 * Shared config sheet has models for all roles (extract, translate, eval).
 *
 * The fixture is for local development only: on Cloud Run (K_SERVICE is set)
 * a missing MODEL_CONFIG_SHEET_ID is an error, so a deploy that loses its env
 * vars can't quietly run on test models.
 *
 * @throws if the sheet ID is missing on Cloud Run, the Config tab has no data
 *   rows, or row 1 is missing a required column
 */
// The Settings tab of the Model Config sheet: admin-adjustable limits, one per
// row ("setting", "value"; extra columns such as "notes" are ignored). A
// missing tab or a missing / invalid value falls back to the default (logged as
// an input problem, so the daily health check reports it): a settings problem
// never stops the pipeline. Keep in sync with extract/loaders.py.
const SETTINGS_SHEET_RANGE = "Settings";
const SETTING_NAME_COLUMN = "setting";
const SETTING_VALUE_COLUMN = "value";
const SETTING_DEFAULTS = Object.freeze({
  green_max_pages: 2,
  yellow_max_pages: 5,
  green_max_blocks: 120,
  yellow_max_blocks: 200,
  words_per_page: 500,
  eval_rerun_limit: 100,
});

/**
 * Settings from the tab's rows (row 1 = headers), defaults where missing or invalid.
 * @param {Array<Array<string>>} rows
 * @returns {Object<string, number>}
 */
function settingsFromRows(rows) {
  const settings = { ...SETTING_DEFAULTS };
  const headers = (rows[0] || []).map((h) => String(h).trim().toLowerCase());
  const nameCol = headers.indexOf(SETTING_NAME_COLUMN);
  const valueCol = headers.indexOf(SETTING_VALUE_COLUMN);
  if (nameCol === -1 || valueCol === -1) {
    logInputProblem(INPUT_SETTINGS, `the ${SETTINGS_SHEET_RANGE} tab needs '${SETTING_NAME_COLUMN}' and ` +
      `'${SETTING_VALUE_COLUMN}' columns in row 1; using the defaults`, { found_headers: headers });
    return settings;
  }
  for (const row of rows.slice(1)) {
    const name = String(row[nameCol] ?? "").trim().toLowerCase();
    if (!(name in SETTING_DEFAULTS)) continue;
    const raw = String(row[valueCol] ?? "").trim();
    const value = /^\d+$/.test(raw) ? Number(raw) : 0;
    if (value > 0) {
      settings[name] = value;
    } else {
      logInputProblem(INPUT_SETTINGS, `${name} = "${raw}" isn't a positive whole number; using the default, ` +
        `${SETTING_DEFAULTS[name]}`, { setting: name });
    }
  }
  return settings;
}

/**
 * The Settings tab as { setting: number }, with defaults for anything missing
 * or invalid. Never throws. Without a Model Config sheet (local development),
 * the defaults.
 */
async function loadSettings() {
  const sheetId = process.env.MODEL_CONFIG_SHEET_ID;
  if (!sheetId) return { ...SETTING_DEFAULTS };
  try {
    const auth = new google.auth.GoogleAuth({ scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"] });
    const sheets = google.sheets({ version: SHEETS_API_VERSION, auth });
    const { data } = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: SETTINGS_SHEET_RANGE });
    return settingsFromRows(data.values || []);
  } catch (err) {
    logInputProblem(INPUT_SETTINGS, `couldn't read the ${SETTINGS_SHEET_RANGE} tab (${err.message}); using the defaults`);
    return { ...SETTING_DEFAULTS };
  }
}

async function loadConfig() {
  const sheetId = process.env.MODEL_CONFIG_SHEET_ID;
  if (!sheetId) {
    if (process.env.K_SERVICE) {
      throw configProblem(
        "MODEL_CONFIG_SHEET_ID is not set. Restore the env var on this service (use --update-env-vars, not --set-env-vars)."
      );
    }
    const fixture = fs.readFileSync(
      path.join(FIXTURES_DIR, "config.json"),
      "utf-8"
    );
    return JSON.parse(fixture);
  }

  const auth = new google.auth.GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });
  const sheets = google.sheets({ version: SHEETS_API_VERSION, auth });
  const { data } = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: MODEL_CONFIG_SHEET_RANGE,
  });

  const rows = data.values || [];
  const headers = (rows[0] || []).map((h) => h.trim());
  const missingColumns = REQUIRED_CONFIG_COLUMNS.filter(
    (column) => !headers.map((h) => h.toLowerCase()).includes(column)
  );
  if (missingColumns.length) {
    throw configProblem(
      `the ${MODEL_CONFIG_SHEET_RANGE} tab is missing expected columns: ${missingColumns.join(", ")}. ` +
        "Row 1 must be the header row, with these exact column names.",
      { missing_columns: missingColumns, found_headers: headers }
    );
  }

  const parsed = parseSheetRows(rows);
  if (!parsed.length) {
    throw configProblem(`the ${MODEL_CONFIG_SHEET_RANGE} tab has no data rows`);
  }

  const models = parsed.map((entry) => ({
    ...entry,
    [COL_ACTIVE]: (entry[COL_ACTIVE] || "").toUpperCase() === ACTIVE_YES,
    [COL_PROVIDER]: (entry[COL_PROVIDER] || "").toLowerCase(),
  }));

  return { models };
}

/**
 * Fetch extraction JSON from Drive by file ID.
 * Falls back to loading from a local fixture path for local dev.
 *
 * Note: the googleapis alt:"media" response is auto-parsed based on the
 * file's content type. This works because our pipeline always writes with
 * mimeType "application/json". If files were uploaded manually with a
 * different MIME type, the return value could be a string instead of an object.
 */
async function loadExtractionJson(fileId) {
  const localPath = process.env.LOCAL_EXTRACTION_JSON_PATH;
  if (localPath) {
    const content = fs.readFileSync(localPath, "utf-8");
    return JSON.parse(content);
  }

  const auth = new google.auth.GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/drive.readonly"],
  });
  const drive = google.drive({ version: DRIVE_API_VERSION, auth });
  const { data } = await drive.files.get({
    fileId,
    alt: "media",
    supportsAllDrives: true,
  });

  return data;
}

/**
 * Load statute reference files from a GCS bucket.
 *
 * Reads all files under the configured prefix, sorted by filename.
 * Each file's first line is treated as the section title (e.g.
 * "# Subtitle 7 — Benefits"); the rest is the statute text.
 */
async function loadStatutes() {
  const bucketName = process.env.STATUTES_GCS_BUCKET;
  const prefix = process.env.STATUTES_GCS_PREFIX || "statutes/md-labor-emply-t8.3/";

  if (!bucketName) {
    const localDir = path.join(FIXTURES_DIR, "statutes");
    if (!fs.existsSync(localDir)) {
      return [];
    }
    return fs
      .readdirSync(localDir)
      .filter((f) => f.endsWith(".txt") || f.endsWith(".md"))
      .sort()
      .map((f) => {
        const content = fs.readFileSync(path.join(localDir, f), "utf-8");
        return parseStatuteFile(f, content);
      });
  }

  const storage = new Storage();
  const [files] = await storage.bucket(bucketName).getFiles({ prefix });

  const statuteFiles = files
    .filter((f) => f.name !== prefix && !f.name.endsWith("/"))
    .sort((a, b) => a.name.localeCompare(b.name));

  const results = [];
  for (const file of statuteFiles) {
    const [content] = await file.download();
    results.push(parseStatuteFile(file.name, content.toString("utf-8")));
  }
  return results;
}

function parseStatuteFile(filename, content) {
  const lines = content.split("\n");
  const firstLine = lines[0] || "";
  const section = firstLine.replace(/^#+\s*/, "").trim() || path.basename(filename, path.extname(filename));
  const body = lines.slice(1).join("\n").trim();
  return { section, body, filename: path.basename(filename) };
}

const STATUTE_URLS_FIXTURE = path.join(FIXTURES_DIR, "statute-urls.json");

function loadStatuteUrls() {
  if (!fs.existsSync(STATUTE_URLS_FIXTURE)) {
    return {};
  }
  return JSON.parse(fs.readFileSync(STATUTE_URLS_FIXTURE, "utf-8"));
}

/**
 * Write translation output to Drive, or to a local fixtures/output directory
 * when DRIVE_TRANSLATION_JSON_FOLDER_ID is not set.
 */
async function writeOutput(filename, data) {
  const content =
    typeof data === "string" ? data : JSON.stringify(data, null, 2);
  const folderId = process.env.DRIVE_TRANSLATION_JSON_FOLDER_ID;

  if (!folderId) {
    const outDir = path.join(FIXTURES_DIR, "output");
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, filename), content);
    return null;
  }

  const auth = new google.auth.GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/drive.file"],
  });
  const drive = google.drive({ version: DRIVE_API_VERSION, auth });

  const { data: created } = await drive.files.create({
    requestBody: { name: filename, parents: [folderId] },
    media: { mimeType: "application/json", body: content },
    fields: "id",
    supportsAllDrives: true,
  });

  return created.id;
}

function formatTimestamp(date) {
  return date
    .toLocaleString("en-US", {
      month: "2-digit",
      day: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
    .replace(",", "");
}

/**
 * Append a row to the Processing Log (columns A–K: fileId, fileName,
 * processedAt, status, durationMs, errorDetails, outputJsonId, provider, model,
 * submittedBy, outputDocUrl, outputDocId). Append-only: never edits an existing row.
 *
 * Translate writes two rows per model: `translated` (or `failed`) as soon as
 * the translation JSON is saved, then `doc-created` (with the doc's URL in outputDocUrl and its
 * ID in outputDocId) or
 * `doc-failed` once the output doc step finishes.
 *
 * @param {string} sourceFileId
 * @param {string} sourceFileName
 * @param {{status: string, provider: string, model: string, outputFileId?: string,
 *          outputDocUrl?: string, outputDocId?: string, error?: string, durationMs?: number,
 *          usage?: {duration_ms?: number}, submittedByEmail?: string}} translationResult
 *   durationMs overrides usage.duration_ms (doc rows time the doc build)
 */
async function logTranslationResult(sourceFileId, sourceFileName, translationResult) {
  const sheetId = process.env.PROCESSING_LOG_SHEET_ID;
  if (!sheetId) {
    console.log("No PROCESSING_LOG_SHEET_ID set — skipping log update");
    return;
  }

  const auth = new google.auth.GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  const sheets = google.sheets({ version: SHEETS_API_VERSION, auth });

  const completedAt = formatTimestamp(new Date());

  const row = [
    sourceFileId || "",
    sourceFileName,
    completedAt,
    translationResult.status,
    translationResult.durationMs ?? translationResult.usage?.duration_ms ?? "",
    translationResult.error || "",
    translationResult.outputFileId || "",
    translationResult.provider,
    translationResult.model,
    translationResult.submittedByEmail || "",
    translationResult.outputDocUrl || "",
    translationResult.outputDocId || "",
  ];

  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId,
    range: `${PROCESSING_LOG_TAB_NAME}!${PROCESSING_LOG_COLUMNS}`,
    valueInputOption: "RAW",
    requestBody: { values: [row] },
  });

  console.log(
    `Logged translation result for ${translationResult.provider}/${translationResult.model} to processing log`
  );
}

function stripExtension(fileName) {
  return path.parse(fileName).name;
}

module.exports = {
  loadDoc,
  loadDocById,
  loadSheetTable,
  loadSheetTableById,
  loadConfig,
  loadSettings,
  settingsFromRows,
  SETTING_DEFAULTS,
  loadExtractionJson,
  loadStatutes,
  loadStatuteUrls,
  parseStatuteFile,
  writeOutput,
  logTranslationResult,
  formatTimestamp,
  parseSheetRows,
  stripExtension,
  DOCS_API_VERSION,
  SHEETS_API_VERSION,
  DRIVE_API_VERSION,
};
