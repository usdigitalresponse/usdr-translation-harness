// Check: the routing sheet (the Orchestrator's ROUTING_SHEET_ID). Reads the
// "Routing (admin)" tab with the Orchestrator's own rules (../routing.js, an
// identical copy of apps-script/orchestrator/routing.js) and reports:
//   - the sheet or tab can't be read, or required columns are missing
//     (the Orchestrator fails every run);
//   - rows that are stopped (their files wait) and rows that fall back to a
//     default for something (their files are translated, but not as set up);
//   - any linked folder, doc or glossary tab the service account can't open.
// It also hands the routed input folders to the queue check's backlog.

const rules = require("../rules");
const { ok, problem } = require("../results");
const { describeAccessError } = require("./access-errors");
const { tabRange, quotedTab, readValues, missingColumns } = require("./sheet-utils");
const { parseRoutingSheet_, ROUTING_TAB_NAME, NO_GLOSSARY } = require("../routing");

const CHECK = "Routing sheet";
// Per cell: its text, and the link behind it (a whole-cell link, or links set
// as text formatting), so linked text resolves the way the Orchestrator's
// getRichTextValues does
const GRID_FIELDS =
  "sheets(data(rowData(values(formattedValue,hyperlink,textFormatRuns(startIndex,format(link(uri)))))))";

/**
 * A grid cell as the Orchestrator sees it: the link behind the whole text,
 * else its text. With text formatting runs, the link counts only if it covers
 * all of the text (the first run starts at 0 and every run has the same
 * link), like RichTextValue.getLinkUrl; cell.hyperlink alone can be a link on
 * part of the text, so it's used only when there are no runs.
 */
function cellValue(cell = {}) {
  const text = cell.formattedValue || "";
  const runs = cell.textFormatRuns || [];
  if (!runs.length) return cell.hyperlink || text;
  const uri = runs[0].format?.link?.uri;
  const wholeText = !runs[0].startIndex && runs.every((run) => run.format?.link?.uri === uri);
  return uri && wholeText ? uri : text;
}

/** The routing tab's rows, links resolved. Throws the API error. */
async function readRoutingRows(sheets, sheetId) {
  const { data } = await sheets.spreadsheets.get({
    spreadsheetId: sheetId,
    ranges: [quotedTab(ROUTING_TAB_NAME)],
    includeGridData: true,
    fields: GRID_FIELDS,
  });
  const rowData = data.sheets?.[0]?.data?.[0]?.rowData || [];
  return rowData.map((row) => (row.values || []).map(cellValue));
}

/** Can the service account open this Drive file or folder? null if so, else why not. */
async function unreadable(drive, id, kind) {
  try {
    await drive.files.get({ fileId: id, fields: "id", supportsAllDrives: true });
    return null;
  } catch (err) {
    return describeAccessError(err, kind, id);
  }
}

/** Problems with a route's glossary tabs (each read, with the glossary's required columns). */
async function glossaryProblems(sheets, glossary) {
  const tabs = glossary.tabs.length ? glossary.tabs : [null];
  const found = [];
  for (const tab of tabs) {
    const label = tab ? `'${tab}' tab` : "first tab";
    let header;
    try {
      [header = []] = await readValues(sheets, glossary.sheetId,
        tab ? tabRange(tab, "1:1") : "1:1");
    } catch (err) {
      found.push(`glossary ${label}: ${describeAccessError(err, "sheet", glossary.sheetId)}`);
      continue;
    }
    const missing = missingColumns(header, rules.GLOSSARY_REQUIRED_COLUMNS);
    if (missing.length) found.push(`glossary ${label} is missing column(s): ${missing.join(", ")}`);
  }
  return found;
}

/**
 * Check every link of one route, once per distinct ID (rows often share a
 * prompt or rubric). checked caches results across routes.
 */
async function linkProblems(clients, route, checked) {
  const links = [
    ["input folder", route.inputFolderId, "folder"],
    ["output folder", route.outputFolderId, "folder"],
    ["extraction prompt", route.extractionPrompt?.docId, "doc"],
    ["translation prompt", route.translationPrompt?.docId, "doc"],
    ["rubric", route.rubric?.docId, "doc"],
  ].filter(([, id]) => id);
  const found = [];
  for (const [label, id, kind] of links) {
    if (!checked.has(id)) checked.set(id, await unreadable(clients.drive, id, kind));
    if (checked.get(id)) found.push(`${label}: ${checked.get(id)}`);
  }
  if (route.glossary && route.glossary !== NO_GLOSSARY) {
    const key = `${route.glossary.sheetId}|${route.glossary.tabs.join(",")}`;
    if (!checked.has(key)) checked.set(key, await glossaryProblems(clients.sheets, route.glossary));
    found.push(...checked.get(key));
  }
  return found;
}

/**
 * @param {{clients: Object, routingSheetId?: string, routedInputFolders?: Array}} ctx
 *   Sets ctx.routedInputFolders ([{name, id}]: every active row's input
 *   folder, stopped rows included) for the queue check's backlog.
 */
async function checkRouting(ctx) {
  const { clients, routingSheetId } = ctx;
  ctx.routedInputFolders = [];
  if (!routingSheetId) {
    return [ok(CHECK, "routing sheet", `${rules.ROUTING_SHEET_ENV} isn't set on the health-check service (routing off)`)];
  }
  const resource = `routing sheet ${routingSheetId}`;

  let rows;
  try {
    rows = await readRoutingRows(clients.sheets, routingSheetId);
  } catch (err) {
    return [problem(CHECK, resource, "routing_sheet_unreadable", describeAccessError(err, "sheet", routingSheetId))];
  }
  const parsed = parseRoutingSheet_(rows);
  if (parsed.fatalProblems.length) {
    return [problem(CHECK, resource, "routing_sheet_columns", parsed.fatalProblems.join("; "))];
  }

  const results = [];
  for (const p of parsed.rowProblems) {
    const where = `${ROUTING_TAB_NAME} row ${p.rowNumber} (${p.path})`;
    const effect = p.inputFolderId
      ? "New files in its input folder wait until this is fixed."
      : "Its input folder isn't watched.";
    results.push(problem(CHECK, where, "routing_row_stopped", `${p.messages.join("; ")}. ${effect}`));
    if (p.inputFolderId) ctx.routedInputFolders.push({ name: p.path, id: p.inputFolderId });
  }

  const checked = new Map();
  for (const route of parsed.routes) {
    ctx.routedInputFolders.push({ name: route.path, id: route.inputFolderId });
    if (route.warnings.length) {
      results.push(problem(CHECK, route.path, "routing_row_fallback",
        `${route.warnings.join("; ")}. Files are translated with the default for these.`));
    }
    const unopened = await linkProblems(clients, route, checked);
    if (unopened.length) {
      results.push(problem(CHECK, route.path, "routing_link_unreadable", unopened.join(" ")));
    }
    if (!route.warnings.length && !unopened.length) results.push(ok(CHECK, route.path));
  }
  if (!parsed.routes.length && !parsed.rowProblems.length) {
    results.push(ok(CHECK, resource, "no active rows"));
  }
  return results;
}

module.exports = { checkRouting, cellValue };
