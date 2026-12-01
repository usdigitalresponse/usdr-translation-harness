// Health check: the routing sheet (checks/routing.js) and the routed folders in
// the queue's backlog. The sheet is parsed with the Orchestrator's own rules,
// from an identical copy of apps-script/orchestrator/routing.js.

const fs = require("fs");
const path = require("path");

const { checkRouting, cellValue } = require("../health-check/checks/routing");
const { checkQueue } = require("../health-check/checks/queue");
const rules = require("../health-check/rules");
const { WHAT_TO_DO } = require("../health-check/runbook");

const SHEET = "routing-sheet-1";
const ID = {
  famliIn: "famliInputFolder000000001",
  csIn: "childSupportInputFolder01",
  out: "outputFolder0000000000001",
  extract: "extractPromptDoc000000001",
  prompt: "flyerPromptDoc00000000001",
  rubric: "rubricDoc0000000000000001",
  famliGlossary: "famliGlossarySheet0000001",
  csGlossary: "childSupportGlossarySheet",
};
const FOLDER = (id) => `https://drive.google.com/drive/folders/${id}`;
const DOC = (id) => `https://docs.google.com/document/d/${id}/edit`;
const SHEETLINK = (id) => `https://docs.google.com/spreadsheets/d/${id}/edit`;

const HEADER = ["Folder Path", "Program", "Extraction Prompt", "Translation Prompt", "Rubric", "Glossary",
  "Glossary Tabs", "Active", "Input", "Output", "Language", "Statutes"];
function row(overrides = {}) {
  const r = {
    "Folder Path": "Input Documents/FAMLI/Spanish/Flyers", Program: "FAMLI",
    "Extraction Prompt": DOC(ID.extract), "Translation Prompt": DOC(ID.prompt), Rubric: DOC(ID.rubric),
    Glossary: SHEETLINK(ID.famliGlossary), "Glossary Tabs": "FAMLI Spanish Glossary", Active: "YES",
    Input: FOLDER(ID.famliIn), Output: FOLDER(ID.out), Language: "Spanish", Statutes: "YES",
    ...overrides,
  };
  return HEADER.map((h) => r[h]);
}
const CS_ROW = {
  "Folder Path": "Input Documents/Child Support/Spanish/Flyers", Program: "Child Support",
  Glossary: SHEETLINK(ID.csGlossary), "Glossary Tabs": "", Input: FOLDER(ID.csIn), Statutes: "NO",
};
const GLOSSARY_HEADER = ["English Term", "Acronym or Abbreviation", "Approved Spanish", "Forbidden Terms",
  "Definition/Context", "Example English", "Example Spanish", "Notes", "Status"];

/** Plain-text grid cells, as spreadsheets.get returns them. */
const grid = (rows) => rows.map((r) => ({ values: r.map((v) => ({ formattedValue: v })) }));

function fakeClients({ rowData = grid([HEADER, row(), row(CS_ROW)]), sheetError, readable, glossaryHeaders } = {}) {
  const ok = readable || new Set(Object.values(ID));
  const headers = glossaryHeaders || {
    [`${ID.famliGlossary}|'FAMLI Spanish Glossary'!1:1`]: [GLOSSARY_HEADER],
    [`${ID.csGlossary}|1:1`]: [GLOSSARY_HEADER],
  };
  return {
    sheets: { spreadsheets: {
      get: jest.fn(async () => {
        if (sheetError) throw sheetError;
        return { data: { sheets: [{ data: [{ rowData }] }] } };
      }),
      values: { get: jest.fn(async ({ spreadsheetId, range }) => {
        const key = `${spreadsheetId}|${range}`;
        if (!(key in headers)) throw Object.assign(new Error(`Unable to parse range: ${range}`), { code: 400 });
        return { data: { values: headers[key] } };
      }) },
    } },
    drive: { files: {
      get: jest.fn(async ({ fileId }) => {
        if (!ok.has(fileId)) throw Object.assign(new Error("File not found"), { code: 404 });
        return { data: { id: fileId } };
      }),
      list: jest.fn(async () => ({ data: { files: [] } })),
    } },
  };
}

async function check(opts = {}, routingSheetId = SHEET) {
  const ctx = { clients: fakeClients(opts), routingSheetId };
  const results = await checkRouting(ctx);
  return { ctx, results, problems: results.filter((r) => r.status === "problem") };
}

describe("routing rules copy", () => {
  test("the health check's routing.js is identical to the Orchestrator's", () => {
    const read = (p) => fs.readFileSync(path.join(__dirname, "..", "..", p), "utf8");
    expect(read("cloud-run/health-check/routing.js")).toBe(read("apps-script/orchestrator/routing.js"));
  });
});

describe("Routing sheet check", () => {
  test("not set: routing off, nothing to report", async () => {
    const { results, ctx } = await check({}, "");
    expect(results).toEqual([expect.objectContaining({ status: "ok", detail: expect.stringContaining("routing off") })]);
    expect(ctx.routedInputFolders).toEqual([]);
  });

  test("a good sheet: each route ok, and its input folders go to the backlog", async () => {
    const { problems, results, ctx } = await check();
    expect(problems).toEqual([]);
    expect(results.map((r) => r.resource)).toEqual([
      "Input Documents/FAMLI/Spanish/Flyers", "Input Documents/Child Support/Spanish/Flyers",
    ]);
    expect(ctx.routedInputFolders).toEqual([
      { name: "Input Documents/FAMLI/Spanish/Flyers", id: ID.famliIn },
      { name: "Input Documents/Child Support/Spanish/Flyers", id: ID.csIn },
    ]);
  });

  test("checks each shared doc once (both rows use the same prompts and rubric)", async () => {
    const clients = fakeClients();
    await checkRouting({ clients, routingSheetId: SHEET });
    const opened = clients.drive.files.get.mock.calls.map((c) => c[0].fileId);
    expect(opened.filter((id) => id === ID.prompt)).toHaveLength(1);
    expect(clients.sheets.spreadsheets.get.mock.calls[0][0]).toMatchObject({
      spreadsheetId: SHEET, ranges: ["'Routing (admin)'"], includeGridData: true,
    });
  });

  test("linked text is read as its link (hyperlink or a single link run), like the Orchestrator", () => {
    expect(cellValue({ formattedValue: "Default Flyers Prompt", hyperlink: DOC(ID.prompt) })).toBe(DOC(ID.prompt));
    expect(cellValue({ formattedValue: "Prompt", textFormatRuns: [{ format: { link: { uri: DOC(ID.prompt) } } }] }))
      .toBe(DOC(ID.prompt));
    expect(cellValue({ formattedValue: "plain" })).toBe("plain");
    // The same link over several runs (e.g. part of it bold) is still the whole text's link
    expect(cellValue({ formattedValue: "Flyer prompt", textFormatRuns: [
      { format: { link: { uri: DOC(ID.prompt) } } }, { startIndex: 6, format: { bold: true, link: { uri: DOC(ID.prompt) } } },
    ] })).toBe(DOC(ID.prompt));
    expect(cellValue()).toBe("");
  });

  test("a link on only part of the text isn't the cell's link (the Orchestrator reads it as text)", () => {
    const partial = { formattedValue: "See Flyer prompt", hyperlink: DOC(ID.prompt) };
    expect(cellValue({ ...partial, textFormatRuns: [{}, { startIndex: 4, format: { link: { uri: DOC(ID.prompt) } } }] }))
      .toBe("See Flyer prompt");
    expect(cellValue({ ...partial, textFormatRuns: [{ startIndex: 4, format: { link: { uri: DOC(ID.prompt) } } }] }))
      .toBe("See Flyer prompt");
    expect(cellValue({ ...partial, textFormatRuns: [
      { format: { link: { uri: DOC(ID.prompt) } } }, { startIndex: 4, format: { link: { uri: DOC(ID.rubric) } } },
    ] })).toBe("See Flyer prompt");
  });

  test("a stopped row is reported, and its folder still goes to the backlog (its files wait)", async () => {
    const { problems, ctx } = await check({ rowData: grid([HEADER, row(), row({ ...CS_ROW, Language: "Chinese" })]) });
    expect(problems.map((p) => p.code)).toEqual(["routing_row_stopped"]);
    expect(problems[0].resource).toBe("Routing (admin) row 3 (Input Documents/Child Support/Spanish/Flyers)");
    expect(problems[0].detail).toMatch(/Language "Chinese" isn't supported yet.*wait until this is fixed/);
    expect(ctx.routedInputFolders.map((f) => f.id).sort()).toEqual([ID.csIn, ID.famliIn]);
  });

  test("a row falling back to a default is reported", async () => {
    const { problems } = await check({ rowData: grid([HEADER, row(), row({ ...CS_ROW, Glossary: "test" })]) });
    expect(problems.map((p) => p.code)).toEqual(["routing_row_fallback"]);
    expect(problems[0].detail).toContain("Glossary isn't a spreadsheet link; using the default");
  });

  test("a folder, doc or glossary tab the service account can't open is reported", async () => {
    const readable = new Set(Object.values(ID).filter((id) => id !== ID.rubric && id !== ID.out));
    const { problems } = await check({
      readable,
      glossaryHeaders: { [`${ID.famliGlossary}|'FAMLI Spanish Glossary'!1:1`]: [GLOSSARY_HEADER] },
    });
    expect(problems.map((p) => [p.resource, p.code])).toEqual([
      ["Input Documents/FAMLI/Spanish/Flyers", "routing_link_unreadable"],
      ["Input Documents/Child Support/Spanish/Flyers", "routing_link_unreadable"],
    ]);
    expect(problems[0].detail).toMatch(/output folder: Folder .* wasn't found.*rubric: Doc .* wasn't found/);
    expect(problems[1].detail).toContain("glossary first tab: The tab doesn't exist");
  });

  test("a glossary tab without the glossary's columns is reported", async () => {
    const { problems } = await check({ glossaryHeaders: {
      [`${ID.famliGlossary}|'FAMLI Spanish Glossary'!1:1`]: [["Term", "Spanish"]],
      [`${ID.csGlossary}|1:1`]: [GLOSSARY_HEADER],
    } });
    expect(problems.map((p) => p.code)).toEqual(["routing_link_unreadable"]);
    expect(problems[0].detail).toContain("glossary 'FAMLI Spanish Glossary' tab is missing column(s): english term");
  });

  test("the sheet can't be read, or the tab is missing required columns", async () => {
    let { problems } = await check({ sheetError: Object.assign(new Error("not found"), { code: 404 }) });
    expect(problems.map((p) => p.code)).toEqual(["routing_sheet_unreadable"]);
    ({ problems } = await check({ rowData: grid([["Folder Path", "Program"], ["x", "y"]]) }));
    expect(problems.map((p) => p.code)).toEqual(["routing_sheet_columns"]);
  });

  test("every problem code here has runbook text", () => {
    for (const code of ["routing_sheet_unreadable", "routing_sheet_columns", "routing_row_stopped",
      "routing_row_fallback", "routing_link_unreadable"]) {
      expect(WHAT_TO_DO).toHaveProperty(code);
    }
  });
});

describe("Orchestrator queue: routed folders in the backlog", () => {
  const LOG_SHEET = "processing-log";
  const settings = { translate: { env: { [rules.PROCESSING_LOG_SHEET_ENV]: LOG_SHEET } } };

  test("lists the default folder and each routed folder once", async () => {
    const clients = fakeClients();
    clients.sheets.spreadsheets.values.get = jest.fn(async () => ({ data: { values: [rules.PROCESSING_LOG_HEADERS] } }));
    await checkQueue({
      settings, clients, now: Date.now(),
      inputFolders: [{ name: "INPUT_FOLDER_ID", id: ID.famliIn }],
      routedInputFolders: [
        { name: "Input Documents/FAMLI/Spanish/Flyers", id: ID.famliIn },
        { name: "Input Documents/Child Support/Spanish/Flyers", id: ID.csIn },
      ],
    });
    const listed = clients.drive.files.list.mock.calls.map((c) => c[0].q.match(/^'([^']+)'/)[1]);
    expect(listed).toEqual([ID.famliIn, ID.csIn]);
  });
});
