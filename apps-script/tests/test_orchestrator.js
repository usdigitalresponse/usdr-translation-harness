const fs = require("fs");
const vm = require("vm");
const path = require("path");

// Apps Script loads every file of the project into one global scope
const ORCHESTRATOR_FILES = ["../orchestrator/routing.js", "../orchestrator/orchestrator.js"]
  .map((f) => path.resolve(__dirname, f));

function loadOrchestrator(globals) {
  const defaults = {
    Logger: { log: jest.fn() },
    PropertiesService: { getScriptProperties: jest.fn() },
    DriveApp: { getFolderById: jest.fn() },
    Drive: mockDriveAdvancedService({}),
    SpreadsheetApp: { openById: jest.fn() },
    UrlFetchApp: { fetch: jest.fn() },
    LockService: mockLock(true),
    ScriptApp: {
      getIdentityToken: jest.fn().mockReturnValue("fake-token"),
      newTrigger: jest.fn(),
    },
    MimeType: {
      PDF: "application/pdf",
      GOOGLE_DOCS: "application/vnd.google-apps.document",
      MICROSOFT_WORD: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    },
    Date: Date,
    ...globals,
  };

  const sandbox = vm.createContext(defaults);
  ORCHESTRATOR_FILES.forEach((file) => vm.runInContext(fs.readFileSync(file, "utf8"), sandbox));
  return sandbox;
}

function mockScriptProperties(props) {
  return mockScriptPropertiesRW(props);
}

function mockScriptPropertiesRW(initial) {
  var store = Object.assign({}, initial || {});
  var propsObj = {
    getProperty: jest.fn(function (k) { return k in store ? store[k] : null; }),
    setProperty: jest.fn(function (k, v) { store[k] = v; }),
    deleteProperty: jest.fn(function (k) { delete store[k]; }),
    getKeys: jest.fn(function () { return Object.keys(store); }),
  };
  return {
    getScriptProperties: jest.fn().mockReturnValue(propsObj),
    _props: propsObj,
    _store: store,
  };
}

function mockLock(available) {
  var lock = { tryLock: jest.fn().mockReturnValue(available), releaseLock: jest.fn() };
  return { getScriptLock: jest.fn().mockReturnValue(lock), _lock: lock };
}

function mockSheet(rows) {
  var sheet = {
    getDataRange: jest.fn().mockReturnValue({
      getValues: jest.fn().mockReturnValue(rows),
    }),
    appendRow: jest.fn(),
  };
  return {
    openById: jest.fn().mockReturnValue({
      getSheetByName: jest.fn().mockReturnValue(sheet),
    }),
    _sheet: sheet,
  };
}

function mockFolder(filesByMimeType) {
  if (Array.isArray(filesByMimeType)) {
    filesByMimeType = { "application/pdf": filesByMimeType };
  }
  return {
    getFolderById: jest.fn().mockReturnValue({
      getName: jest.fn().mockReturnValue("Test Folder"),
      getFilesByType: jest.fn().mockImplementation(function (mimeType) {
        var files = filesByMimeType[mimeType] || [];
        var index = 0;
        return {
          hasNext: function () { return index < files.length; },
          next: function () { return files[index++]; },
        };
      }),
    }),
  };
}

function makeFile(id, name, mimeType) {
  return {
    getId: jest.fn().mockReturnValue(id),
    getName: jest.fn().mockReturnValue(name),
    getMimeType: jest.fn().mockReturnValue(mimeType || "application/pdf"),
    getSize: jest.fn().mockReturnValue(1024),
  };
}

function mockDriveAdvancedService(emailsByFileId) {
  return {
    Files: {
      get: jest.fn().mockImplementation(function (fileId) {
        var email = emailsByFileId && emailsByFileId[fileId];
        return {
          lastModifyingUser: email ? { emailAddress: email } : null,
        };
      }),
    },
  };
}

var VALID_PROPS = {
  INPUT_FOLDER_ID: "folder-123",
  EXTRACT_FUNCTION_URL: "https://extract.example.com",
  PLAIN_LANGUAGE_EVAL_FUNCTION_URL: "https://pl-eval.example.com",
  PROCESSING_LOG_SHEET_ID: "sheet-456",
};

var HEADER_ROW = [
  "fileId", "fileName", "processedAt", "status", "durationMs", "errorDetails",
  "outputJsonId", "provider", "model", "submittedBy", "outputDocUrl", "outputDocId",
];
var HEADER_ROW_WITH_ROUTE = HEADER_ROW.concat(["routePath"]);

// ── Routing sheet fixtures (see test_routing.js for the parser itself) ─────

var ROUTING_SHEET_ID = "routing-sheet-1";
var ROUTED_PROPS = Object.assign({}, VALID_PROPS, { ROUTING_SHEET_ID: ROUTING_SHEET_ID });
var ROUTE_IDS = {
  famliIn: "famliInputFolder000000001",
  medicaidIn: "medicaidInputFolder000001",
  out: "outputFolder0000000000001",
  prompt: "flyerPromptDoc00000000001",
  rubric: "famliRubricDoc00000000001",
  glossary: "famliGlossarySheet0000001",
};
var ROUTING_HEADER = ["Folder Path", "Program", "Extraction Prompt", "Translation Prompt", "Rubric",
  "Glossary", "Glossary Tabs", "Statutes", "Active", "Input", "Output", "Language"];
var DOC_LINK = "https://docs.google.com/document/d/";
function routeRow(folderPath, program, inputId, overrides) {
  var row = Object.assign({
    "Folder Path": folderPath, Program: program,
    "Extraction Prompt": DOC_LINK + ROUTE_IDS.prompt, "Translation Prompt": DOC_LINK + ROUTE_IDS.prompt,
    Rubric: DOC_LINK + ROUTE_IDS.rubric, Glossary: "N/A", "Glossary Tabs": "", Statutes: "NO", Active: "YES",
    Input: "https://drive.google.com/drive/folders/" + inputId,
    Output: "https://drive.google.com/drive/folders/" + ROUTE_IDS.out,
  }, overrides || {});
  return ROUTING_HEADER.map(function (h) { return row[h]; });
}
var FAMLI_ROUTE_ROW = routeRow("Input Documents/FAMLI/Spanish", "FAMLI", ROUTE_IDS.famliIn, {
  Glossary: "https://docs.google.com/spreadsheets/d/" + ROUTE_IDS.glossary,
  "Glossary Tabs": "FAMLI Spanish Glossary", Statutes: "YES",
});
var MEDICAID_ROUTE_ROW = routeRow("Input Documents/Medicaid/Spanish", "Medicaid", ROUTE_IDS.medicaidIn);

/** { [ROUTING_SHEET_ID]: tabs } for mockSpreadsheets. */
function routingSheet(routingRows) {
  var tabs = {};
  tabs["Routing (admin)"] = [ROUTING_HEADER].concat(routingRows || [FAMLI_ROUTE_ROW, MEDICAID_ROUTE_ROW]);
  var sheets = {};
  sheets[ROUTING_SHEET_ID] = tabs;
  return sheets;
}

/**
 * SpreadsheetApp with several spreadsheets: { sheetId: { tabName: rows } }.
 * _appended collects appendRow calls on any tab.
 */
function mockSpreadsheets(spreadsheets) {
  var appended = [];
  return {
    openById: jest.fn(function (id) {
      var tabs = spreadsheets[id];
      if (!tabs) throw new Error("No spreadsheet " + id);
      return {
        getSheetByName: jest.fn(function (name) {
          if (!tabs[name]) return null;
          var rows = tabs[name];
          return {
            getDataRange: jest.fn().mockReturnValue({
              // A cell given as { text, url } is linked text: getValues sees the text
              getValues: jest.fn().mockReturnValue(rows.map(function (row) {
                return row.map(function (cell) { return cell && cell.url ? cell.text : cell; });
              })),
              getRichTextValues: jest.fn().mockReturnValue(rows.map(function (row) {
                return row.map(function (cell) {
                  var url = cell && cell.url ? cell.url : null;
                  return { getLinkUrl: function () { return url; } };
                });
              })),
            }),
            appendRow: jest.fn(function (row) { appended.push(row); }),
          };
        }),
      };
    }),
    _appended: appended,
  };
}

/** DriveApp whose folders are { folderId: [files] }. */
function mockFolders(filesByFolderId) {
  return {
    getFolderById: jest.fn(function (id) {
      if (!filesByFolderId[id]) throw new Error("No folder " + id);
      return mockFolder(filesByFolderId[id]).getFolderById();
    }),
  };
}

function payloads(fetchMock) {
  return fetchMock.mock.calls.map(function (c) { return JSON.parse(c[1].payload); });
}

describe("getConfig", () => {
  test("returns config when all properties are set", () => {
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptProperties(VALID_PROPS),
    });

    var config = ctx.getConfig();

    expect(config.EXTRACT_URL).toBe("https://extract.example.com");
    expect(config.PLAIN_LANGUAGE_EVAL_URL).toBe("https://pl-eval.example.com");
    expect(config.PROCESSING_LOG_SHEET_ID).toBe("sheet-456");
  });

  test("throws when properties are missing", () => {
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptProperties({}),
    });

    expect(() => ctx.getConfig()).toThrow("Missing required script properties");
  });

  test("lists all missing property names", () => {
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptProperties({ EXTRACT_FUNCTION_URL: "x" }),
    });

    expect(() => ctx.getConfig()).toThrow("PLAIN_LANGUAGE_EVAL_FUNCTION_URL");
    expect(() => ctx.getConfig()).toThrow("PROCESSING_LOG_SHEET_ID");
  });
});

describe("getProcessedFileIds", () => {
  test("returns per-service sets of processed file IDs", () => {
    var sheetMock = mockSheet([
      HEADER_ROW,
      ["file-1", "a.pdf", new Date(), "triggered", 100, ""],
      ["file-1", "a.pdf", new Date(), "pl-eval-triggered", 80, ""],
      ["file-2", "b.pdf", new Date(), "failed", 50, "HTTP 500"],
      ["file-3", "c.pdf", new Date(), "triggered", 200, ""],
    ]);

    var ctx = loadOrchestrator({ SpreadsheetApp: sheetMock });
    var ids = ctx.getProcessedFileIds("sheet-456");

    expect(ids.extract.has("file-1")).toBe(true);
    expect(ids.extract.has("file-3")).toBe(true);
    expect(ids.extract.has("file-2")).toBe(false);
    expect(ids.plEval.has("file-1")).toBe(true);
    expect(ids.plEval.has("file-3")).toBe(false);
  });

  test("includes extracted and complete statuses as processed for extract", () => {
    var sheetMock = mockSheet([
      HEADER_ROW,
      ["file-1", "a.pdf", new Date(), "complete", 100, ""],
      ["file-2", "a.pdf", new Date(), "extracted", "", "", "drive-id-1", "anthropic", "claude-sonnet-4-6"],
      ["file-3", "b.pdf", new Date(), "failed", 50, "HTTP 500"],
      ["file-2", "a.pdf", new Date(), "pl-eval-complete", 90, ""],
    ]);

    var ctx = loadOrchestrator({ SpreadsheetApp: sheetMock });
    var ids = ctx.getProcessedFileIds("sheet-456");

    expect(ids.extract.has("file-1")).toBe(true);
    expect(ids.extract.has("file-2")).toBe(true);
    expect(ids.extract.has("file-3")).toBe(false);
    expect(ids.plEval.has("file-2")).toBe(true);
    expect(ids.plEval.has("file-1")).toBe(false);
  });

  test("throws when row 1 isn't the expected header row", () => {
    var sheetMock = mockSheet([
      ["Last updated: Oct 1"],
      HEADER_ROW,
      ["file-1", "a.pdf", new Date(), "triggered", 100, ""],
    ]);

    var ctx = loadOrchestrator({ SpreadsheetApp: sheetMock });

    expect(() => ctx.getProcessedFileIds("sheet-456")).toThrow("header row doesn't match");
  });

  test("throws when a column is renamed or moved", () => {
    var renamed = HEADER_ROW.map(function (h) { return h === "outputJsonId" ? "extractionFileId" : h; });
    var ctx = loadOrchestrator({ SpreadsheetApp: mockSheet([renamed]) });

    expect(() => ctx.getProcessedFileIds("sheet-456")).toThrow("Found: fileId, fileName, processedAt, status, durationMs, errorDetails, extractionFileId");
  });

  test("accepts headers in any case, with extra columns after the expected ones", () => {
    var header = HEADER_ROW.map(function (h) { return h.toUpperCase(); }).concat(["notes"]);
    var ctx = loadOrchestrator({ SpreadsheetApp: mockSheet([header]) });

    expect(ctx.getProcessedFileIds("sheet-456").extract.size).toBe(0);
  });

  test("returns empty sets when sheet has only headers", () => {
    var sheetMock = mockSheet([HEADER_ROW]);

    var ctx = loadOrchestrator({ SpreadsheetApp: sheetMock });
    var ids = ctx.getProcessedFileIds("sheet-456");

    expect(ids.extract.size).toBe(0);
    expect(ids.plEval.size).toBe(0);
  });
});

describe("logProcessingResult", () => {
  test("logs triggered status for successful extract result", () => {
    var sheetMock = mockSheet([HEADER_ROW]);
    var ctx = loadOrchestrator({ SpreadsheetApp: sheetMock });
    var file = makeFile("file-1", "test.pdf");

    ctx.logProcessingResult("sheet-456", file, {
      success: true,
      durationMs: 150,
      error: "",
    }, "triggered", "failed");

    var row = sheetMock._sheet.appendRow.mock.calls[0][0];
    expect(row[0]).toBe("file-1");
    expect(row[1]).toBe("test.pdf");
    expect(row[3]).toBe("triggered");
    expect(row[4]).toBe(150);
    expect(row[5]).toBe("");
  });

  test("logs pl-eval-triggered status for successful eval result", () => {
    var sheetMock = mockSheet([HEADER_ROW]);
    var ctx = loadOrchestrator({ SpreadsheetApp: sheetMock });
    var file = makeFile("file-1", "test.pdf");

    ctx.logProcessingResult("sheet-456", file, {
      success: true,
      durationMs: 120,
      error: "",
    }, "pl-eval-triggered", "pl-eval-failed");

    var row = sheetMock._sheet.appendRow.mock.calls[0][0];
    expect(row[3]).toBe("pl-eval-triggered");
  });

  test("logs failed status with error detail", () => {
    var sheetMock = mockSheet([HEADER_ROW]);
    var ctx = loadOrchestrator({ SpreadsheetApp: sheetMock });
    var file = makeFile("file-1", "test.pdf");

    ctx.logProcessingResult("sheet-456", file, {
      success: false,
      durationMs: 300,
      error: "HTTP 500: Internal Server Error",
    }, "triggered", "failed");

    var row = sheetMock._sheet.appendRow.mock.calls[0][0];
    expect(row[3]).toBe("failed");
    expect(row[4]).toBe(300);
    expect(row[5]).toBe("HTTP 500: Internal Server Error");
  });

  test("writes Submitted By to column J, leaving G–I, K and L blank", () => {
    var sheetMock = mockSheet([HEADER_ROW]);
    var ctx = loadOrchestrator({ SpreadsheetApp: sheetMock });
    var file = makeFile("file-1", "test.pdf");

    ctx.logProcessingResult("sheet-456", file, {
      success: true,
      durationMs: 150,
      error: "",
      submittedByEmail: "person@example.gov",
    }, "triggered", "failed");

    var row = sheetMock._sheet.appendRow.mock.calls[0][0];
    expect(row).toHaveLength(12);
    expect(row.slice(6, 9)).toEqual(["", "", ""]);
    expect(row[9]).toBe("person@example.gov");
    expect(row[10]).toBe("");
    expect(row[11]).toBe("");
  });
});

describe("callCloudRunFunction", () => {
  test("returns success when response is 202", () => {
    var ctx = loadOrchestrator({
      UrlFetchApp: {
        fetch: jest.fn().mockReturnValue({
          getResponseCode: jest.fn().mockReturnValue(202),
          getContentText: jest.fn().mockReturnValue('{"status":"accepted"}'),
        }),
      },
    });
    var file = makeFile("file-1", "test.pdf");

    var result = ctx.callCloudRunFunction(file, "https://extract.example.com", "Extract");

    expect(result.success).toBe(true);
    expect(result.error).toBe("");
  });

  test("returns failure with error detail when response is not 202", () => {
    var ctx = loadOrchestrator({
      UrlFetchApp: {
        fetch: jest.fn().mockReturnValue({
          getResponseCode: jest.fn().mockReturnValue(500),
          getContentText: jest.fn().mockReturnValue("Internal Server Error"),
        }),
      },
    });
    var file = makeFile("file-1", "test.pdf");

    var result = ctx.callCloudRunFunction(file, "https://extract.example.com", "Extract");

    expect(result.success).toBe(false);
    expect(result.error).toContain("HTTP 500");
    expect(result.error).toContain("Internal Server Error");
  });

  test("sends fileId and fileName in payload", () => {
    var fetchMock = jest.fn().mockReturnValue({
      getResponseCode: jest.fn().mockReturnValue(202),
      getContentText: jest.fn().mockReturnValue(""),
    });
    var ctx = loadOrchestrator({ UrlFetchApp: { fetch: fetchMock } });
    var file = makeFile("file-1", "test.pdf");

    ctx.callCloudRunFunction(file, "https://extract.example.com", "Extract");

    var options = fetchMock.mock.calls[0][1];
    var payload = JSON.parse(options.payload);
    expect(payload.fileId).toBe("file-1");
    expect(payload.fileName).toBe("test.pdf");
    expect(payload.mimeType).toBe("application/pdf");
  });

  test("includes submittedByName (Drive displayName) alongside the email", () => {
    var fetchMock = jest.fn().mockReturnValue({
      getResponseCode: jest.fn().mockReturnValue(202),
      getContentText: jest.fn().mockReturnValue(""),
    });
    var drive = { Files: { get: jest.fn().mockReturnValue({
      lastModifyingUser: { emailAddress: "pat@example.gov", displayName: "Pat Lee" },
    }) } };
    var ctx = loadOrchestrator({ UrlFetchApp: { fetch: fetchMock }, Drive: drive });

    ctx.callCloudRunFunction(makeFile("file-1", "test.pdf"), "https://extract.example.com", "Extract");

    var payload = JSON.parse(fetchMock.mock.calls[0][1].payload);
    expect(payload.submittedByEmail).toBe("pat@example.gov");
    expect(payload.submittedByName).toBe("Pat Lee");
  });

  test("includes submittedByEmail from Drive Advanced Service", () => {
    var fetchMock = jest.fn().mockReturnValue({
      getResponseCode: jest.fn().mockReturnValue(202),
      getContentText: jest.fn().mockReturnValue(""),
    });
    var ctx = loadOrchestrator({
      UrlFetchApp: { fetch: fetchMock },
      Drive: mockDriveAdvancedService({ "file-1": "uploader@example.com" }),
    });
    var file = makeFile("file-1", "test.pdf");

    ctx.callCloudRunFunction(file, "https://extract.example.com", "Extract");

    var options = fetchMock.mock.calls[0][1];
    var payload = JSON.parse(options.payload);
    expect(payload.submittedByEmail).toBe("uploader@example.com");
  });

  test("finds Shared Drive files (passes supportsAllDrives)", () => {
    var fetchMock = jest.fn().mockReturnValue({
      getResponseCode: jest.fn().mockReturnValue(202),
      getContentText: jest.fn().mockReturnValue(""),
    });
    // Like the real API: a Shared Drive file is "not found" unless supportsAllDrives is set
    var sharedDrive = { Files: { get: jest.fn().mockImplementation(function (fileId, options) {
      if (!options || !options.supportsAllDrives) throw new Error("File not found: " + fileId);
      return { lastModifyingUser: { emailAddress: "uploader@maryland.gov" } };
    }) } };
    var ctx = loadOrchestrator({
      UrlFetchApp: { fetch: fetchMock },
      Drive: sharedDrive,
    });
    var file = makeFile("file-1", "test.pdf");

    ctx.callCloudRunFunction(file, "https://extract.example.com", "Extract");

    var payload = JSON.parse(fetchMock.mock.calls[0][1].payload);
    expect(payload.submittedByEmail).toBe("uploader@maryland.gov");
  });

  test("sends empty submittedByEmail when Drive.Files.get fails", () => {
    var fetchMock = jest.fn().mockReturnValue({
      getResponseCode: jest.fn().mockReturnValue(202),
      getContentText: jest.fn().mockReturnValue(""),
    });
    var brokenDrive = { Files: { get: jest.fn().mockImplementation(function () { throw new Error("no access"); }) } };
    var ctx = loadOrchestrator({
      UrlFetchApp: { fetch: fetchMock },
      Drive: brokenDrive,
    });
    var file = makeFile("file-1", "test.pdf");

    ctx.callCloudRunFunction(file, "https://extract.example.com", "Extract");

    var options = fetchMock.mock.calls[0][1];
    var payload = JSON.parse(options.payload);
    expect(payload.submittedByEmail).toBe("");
  });

  test("sends identity token in authorization header", () => {
    var fetchMock = jest.fn().mockReturnValue({
      getResponseCode: jest.fn().mockReturnValue(202),
      getContentText: jest.fn().mockReturnValue(""),
    });
    var ctx = loadOrchestrator({ UrlFetchApp: { fetch: fetchMock } });
    var file = makeFile("file-1", "test.pdf");

    ctx.callCloudRunFunction(file, "https://extract.example.com", "Extract");

    var options = fetchMock.mock.calls[0][1];
    expect(options.headers.Authorization).toBe("Bearer fake-token");
  });
});

describe("watchForNewFiles", () => {
  test("fails the run without calling anything when the header row is wrong", () => {
    var badHeader = HEADER_ROW.slice(0, 6).concat(["NEW COLUMN"], HEADER_ROW.slice(6));
    var fetchMock = jest.fn();
    var errorSpy = jest.spyOn(console, "error").mockImplementation();

    var ctx = loadOrchestrator({
      PropertiesService: mockScriptProperties(VALID_PROPS),
      DriveApp: mockFolder([makeFile("file-1", "new.pdf")]),
      SpreadsheetApp: mockSheet([badHeader]),
      UrlFetchApp: { fetch: fetchMock },
    });

    expect(() => ctx.watchForNewFiles()).toThrow("header row doesn't match");
    expect(fetchMock).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  test("skips files already triggered for both services", () => {
    var sheetMock = mockSheet([
      HEADER_ROW,
      ["file-1", "old.pdf", new Date(), "triggered", 100, ""],
      ["file-1", "old.pdf", new Date(), "pl-eval-triggered", 80, ""],
    ]);
    var fetchMock = jest.fn().mockReturnValue({
      getResponseCode: jest.fn().mockReturnValue(202),
      getContentText: jest.fn().mockReturnValue(""),
    });

    var ctx = loadOrchestrator({
      PropertiesService: mockScriptProperties(VALID_PROPS),
      DriveApp: mockFolder([makeFile("file-1", "old.pdf")]),
      SpreadsheetApp: sheetMock,
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.watchForNewFiles();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("calls eval for file already triggered for extract only", () => {
    var sheetMock = mockSheet([
      HEADER_ROW,
      ["file-1", "old.pdf", new Date(), "triggered", 100, ""],
    ]);
    var fetchMock = jest.fn().mockReturnValue({
      getResponseCode: jest.fn().mockReturnValue(202),
      getContentText: jest.fn().mockReturnValue(""),
    });

    var ctx = loadOrchestrator({
      PropertiesService: mockScriptProperties(VALID_PROPS),
      DriveApp: mockFolder([makeFile("file-1", "old.pdf")]),
      SpreadsheetApp: sheetMock,
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.watchForNewFiles();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://pl-eval.example.com");
    var row = sheetMock._sheet.appendRow.mock.calls[0][0];
    expect(row[3]).toBe("pl-eval-triggered");
  });

  test("processes new files with both extract and eval calls", () => {
    var sheetMock = mockSheet([HEADER_ROW]);
    var fetchMock = jest.fn().mockReturnValue({
      getResponseCode: jest.fn().mockReturnValue(202),
      getContentText: jest.fn().mockReturnValue(""),
    });

    var ctx = loadOrchestrator({
      PropertiesService: mockScriptProperties(VALID_PROPS),
      DriveApp: mockFolder([makeFile("file-new", "new.pdf")]),
      SpreadsheetApp: sheetMock,
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.watchForNewFiles();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe("https://extract.example.com");
    expect(fetchMock.mock.calls[1][0]).toBe("https://pl-eval.example.com");
    expect(sheetMock._sheet.appendRow).toHaveBeenCalledTimes(2);

    var extractRow = sheetMock._sheet.appendRow.mock.calls[0][0];
    var evalRow = sheetMock._sheet.appendRow.mock.calls[1][0];
    expect(extractRow[0]).toBe("file-new");
    expect(extractRow[3]).toBe("triggered");
    expect(evalRow[0]).toBe("file-new");
    expect(evalRow[3]).toBe("pl-eval-triggered");
  });

  test("continues eval call when extract fails for a file", () => {
    var sheetMock = mockSheet([HEADER_ROW]);
    var fetchMock = jest.fn()
      .mockImplementationOnce(function () { throw new Error("network error"); })
      .mockReturnValue({
        getResponseCode: jest.fn().mockReturnValue(202),
        getContentText: jest.fn().mockReturnValue(""),
      });

    var ctx = loadOrchestrator({
      PropertiesService: mockScriptProperties(VALID_PROPS),
      DriveApp: mockFolder([makeFile("file-1", "test.pdf")]),
      SpreadsheetApp: sheetMock,
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.watchForNewFiles();

    expect(sheetMock._sheet.appendRow).toHaveBeenCalledTimes(2);
    var extractRow = sheetMock._sheet.appendRow.mock.calls[0][0];
    var evalRow = sheetMock._sheet.appendRow.mock.calls[1][0];
    expect(extractRow[3]).toBe("failed");
    expect(extractRow[5]).toBe("network error");
    expect(evalRow[3]).toBe("pl-eval-triggered");
  });

  test("processes Google Docs and DOCX files alongside PDFs for both services", () => {
    var sheetMock = mockSheet([HEADER_ROW]);
    var fetchMock = jest.fn().mockReturnValue({
      getResponseCode: jest.fn().mockReturnValue(202),
      getContentText: jest.fn().mockReturnValue(""),
    });

    var ctx = loadOrchestrator({
      PropertiesService: mockScriptProperties(VALID_PROPS),
      DriveApp: mockFolder({
        "application/pdf": [makeFile("f1", "doc.pdf", "application/pdf")],
        "application/vnd.google-apps.document": [makeFile("f2", "My Doc", "application/vnd.google-apps.document")],
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [makeFile("f3", "report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")],
      }),
      SpreadsheetApp: sheetMock,
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.watchForNewFiles();

    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  test("fails the run, without calling anything, when script properties are missing", () => {
    var fetchMock = jest.fn();
    var consoleMock = { error: jest.fn(), log: jest.fn() };
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptProperties({}),
      UrlFetchApp: { fetch: fetchMock },
      console: consoleMock,
    });

    expect(() => ctx.watchForNewFiles()).toThrow("Missing required script properties");
    expect(consoleMock.error).toHaveBeenCalledWith(
      expect.stringContaining("Configuration error: Missing required script properties"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ── Attempt cap, per-run file budget, run lock ───────────────────────────

  function accepted() {
    return { getResponseCode: jest.fn().mockReturnValue(202), getContentText: jest.fn().mockReturnValue("") };
  }
  function rejected() {
    return { getResponseCode: jest.fn().mockReturnValue(503), getContentText: jest.fn().mockReturnValue("unavailable") };
  }
  function statuses(sheetMock) {
    return sheetMock._sheet.appendRow.mock.calls.map(function (c) { return c[0][3]; });
  }

  function failedRows(fileId, status, n) {
    return Array.from({ length: n }, function () { return [fileId, "a.pdf", new Date(), status, 1, "HTTP 503"]; });
  }

  test("a file with fewer than 3 failed rows is sent again", () => {
    var sheetMock = mockSheet([HEADER_ROW].concat(failedRows("f1", "failed", 2), [["f1", "a.pdf", new Date(), "pl-eval-triggered", 1, ""]]));
    var fetchMock = jest.fn().mockReturnValue(accepted());
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptPropertiesRW(VALID_PROPS),
      DriveApp: mockFolder([makeFile("f1", "a.pdf")]),
      SpreadsheetApp: sheetMock,
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.watchForNewFiles();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(statuses(sheetMock)).toEqual(["triggered"]);
  });

  test("after 3 failed rows: no call, and a gave-up row with the reason", () => {
    var sheetMock = mockSheet([HEADER_ROW].concat(failedRows("f1", "failed", 3), [["f1", "a.pdf", new Date(), "pl-eval-triggered", 1, ""]]));
    var fetchMock = jest.fn().mockReturnValue(accepted());
    var consoleMock = { error: jest.fn(), log: jest.fn() };
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptPropertiesRW(VALID_PROPS),
      DriveApp: mockFolder([makeFile("f1", "a.pdf")]),
      SpreadsheetApp: sheetMock,
      UrlFetchApp: { fetch: fetchMock },
      console: consoleMock,
    });

    ctx.watchForNewFiles();

    expect(fetchMock).not.toHaveBeenCalled();
    var row = sheetMock._sheet.appendRow.mock.calls[0][0];
    expect(row[3]).toBe("extract-gave-up");
    expect(row[5]).toContain("Gave up after 3 failed attempts to start Extract");
    expect(consoleMock.error).toHaveBeenCalledWith(expect.stringContaining("Gave up after 3 failed attempts"));
  });

  test("counts each service separately", () => {
    var sheetMock = mockSheet([HEADER_ROW].concat(failedRows("f1", "pl-eval-failed", 3)));
    var fetchMock = jest.fn().mockReturnValue(accepted());
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptPropertiesRW(VALID_PROPS),
      DriveApp: mockFolder([makeFile("f1", "a.pdf")]),
      SpreadsheetApp: sheetMock,
      UrlFetchApp: { fetch: fetchMock },
      console: { error: jest.fn(), log: jest.fn() },
    });

    ctx.watchForNewFiles();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://extract.example.com");
    expect(statuses(sheetMock)).toEqual(["triggered", "pl-eval-gave-up"]);
  });

  test("three failing runs, then a gave-up row on the fourth, then nothing", () => {
    var rows = [HEADER_ROW];
    var sheetMock = mockSheet(rows);
    sheetMock._sheet.appendRow.mockImplementation(function (row) { rows.push(row); });
    var fetchMock = jest.fn().mockReturnValue(rejected());
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptPropertiesRW(VALID_PROPS),
      DriveApp: mockFolder([makeFile("f1", "a.pdf")]),
      SpreadsheetApp: sheetMock,
      UrlFetchApp: { fetch: fetchMock },
      console: { error: jest.fn(), log: jest.fn() },
    });

    for (var run = 0; run < 5; run++) ctx.watchForNewFiles();

    expect(fetchMock).toHaveBeenCalledTimes(6);  // 3 attempts each for Extract and PL eval
    expect(rows.slice(1).map(function (r) { return r[3]; })).toEqual([
      "failed", "pl-eval-failed", "failed", "pl-eval-failed", "failed", "pl-eval-failed",
      "extract-gave-up", "pl-eval-gave-up",
    ]);
  });

  test("a call that throws (e.g. UrlFetch timeout) is logged as a failed attempt", () => {
    var sheetMock = mockSheet([HEADER_ROW]);
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptPropertiesRW(VALID_PROPS),
      DriveApp: mockFolder([makeFile("f1", "a.pdf")]),
      SpreadsheetApp: sheetMock,
      UrlFetchApp: { fetch: jest.fn()
        .mockImplementationOnce(function () { throw new Error("Timeout"); })
        .mockReturnValue(accepted()) },
    });

    ctx.watchForNewFiles();

    expect(statuses(sheetMock)).toEqual(["failed", "pl-eval-triggered"]);
  });

  test("gave-up rows count as done: the file isn't sent again", () => {
    var fetchMock = jest.fn();
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptPropertiesRW(VALID_PROPS),
      DriveApp: mockFolder([makeFile("f1", "a.pdf")]),
      SpreadsheetApp: mockSheet([
        HEADER_ROW,
        ["f1", "a.pdf", new Date(), "extract-gave-up", "", ""],
        ["f1", "a.pdf", new Date(), "pl-eval-gave-up", "", ""],
      ]),
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.watchForNewFiles();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("sends at most 10 files per run, across all routed folders; the rest wait", () => {
    var folderA = Array.from({ length: 7 }, function (_, i) { return makeFile("a" + i, "a" + i + ".pdf"); });
    var folderB = Array.from({ length: 6 }, function (_, i) { return makeFile("b" + i, "b" + i + ".pdf"); });
    var fetchMock = jest.fn().mockReturnValue(accepted());
    var logMock = { log: jest.fn() };
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptPropertiesRW(ROUTED_PROPS),
      DriveApp: mockFolders(Object.fromEntries([[ROUTE_IDS.famliIn, folderA], [ROUTE_IDS.medicaidIn, folderB]])),
      SpreadsheetApp: mockSpreadsheets({ [VALID_PROPS.PROCESSING_LOG_SHEET_ID]: { ProcessingLog: [HEADER_ROW] }, ...routingSheet() }),
      UrlFetchApp: { fetch: fetchMock },
      Logger: logMock,
    });

    ctx.watchForNewFiles();

    var sentIds = new Set(fetchMock.mock.calls.map(function (c) { return JSON.parse(c[1].payload).fileId; }));
    expect(sentIds.size).toBe(10);
    expect(fetchMock).toHaveBeenCalledTimes(20);  // Extract + PL eval for each
    expect(logMock.log).toHaveBeenCalledWith(expect.stringContaining("waiting for the next run"), 3, 10);
  });

  test("files that are already done don't use up the budget", () => {
    var done = Array.from({ length: 12 }, function (_, i) { return makeFile("d" + i, "d" + i + ".pdf"); });
    var rows = [HEADER_ROW];
    done.forEach(function (f) {
      rows.push([f.getId(), "x", new Date(), "triggered", 1, ""]);
      rows.push([f.getId(), "x", new Date(), "pl-eval-triggered", 1, ""]);
    });
    var fetchMock = jest.fn().mockReturnValue(accepted());
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptPropertiesRW(VALID_PROPS),
      DriveApp: mockFolder(done.concat([makeFile("new", "new.pdf")])),
      SpreadsheetApp: mockSheet(rows),
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.watchForNewFiles();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("skips the run when the previous one still holds the lock", () => {
    var fetchMock = jest.fn();
    var lock = mockLock(false);
    var consoleMock = { error: jest.fn(), log: jest.fn() };
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptPropertiesRW(VALID_PROPS),
      DriveApp: mockFolder([makeFile("f1", "a.pdf")]),
      SpreadsheetApp: mockSheet([HEADER_ROW]),
      UrlFetchApp: { fetch: fetchMock },
      LockService: lock,
      console: consoleMock,
    });

    ctx.watchForNewFiles();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleMock.error).toHaveBeenCalledWith(expect.stringContaining("still in progress; skipping"));
    expect(lock._lock.releaseLock).not.toHaveBeenCalled();
  });

  test("releases the lock even when the run fails", () => {
    var lock = mockLock(true);
    var errorSpy = jest.spyOn(console, "error").mockImplementation();
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptPropertiesRW({}),
      LockService: lock,
    });

    expect(() => ctx.watchForNewFiles()).toThrow("Missing required script properties");
    expect(lock._lock.releaseLock).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

var CONFIG_HEADER = ["role", "provider", "model", "active"];
var CONFIG_ROWS = [
  CONFIG_HEADER,
  ["translate", "anthropic", "claude-opus-4-8", "YES"],
  ["translate", "google", "gemini-3.5-flash", "NO"],   // inactive → excluded
  ["eval", "anthropic", "claude-opus-4-8", "YES"],
  ["extract", "anthropic", "claude-sonnet-4-6", "YES"], // non-drift role → excluded
];
// Sorted, active, drift-relevant roles only.
var EXPECTED_SIGNATURE =
  "eval:anthropic:claude-opus-4-8|translate:anthropic:claude-opus-4-8";

var TRIGGER_PROPS = {
  MODEL_CONFIG_SHEET_ID: "cfg-sheet",
  EVAL_DRIFT_FUNCTION_URL: "https://drift.example.com",
};

function acceptedFetch() {
  return jest.fn().mockReturnValue({
    getResponseCode: jest.fn().mockReturnValue(202),
    getContentText: jest.fn().mockReturnValue('{"status":"accepted"}'),
  });
}

describe("watchForNewFiles with a routing sheet (ROUTING_SHEET_ID)", () => {
  function accepted() {
    return { getResponseCode: jest.fn().mockReturnValue(202), getContentText: jest.fn().mockReturnValue("") };
  }
  function run(options) {
    var fetchMock = jest.fn().mockReturnValue(accepted());
    var consoleMock = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
    var spreadsheets = mockSpreadsheets(Object.assign(
      { [VALID_PROPS.PROCESSING_LOG_SHEET_ID]: { ProcessingLog: options.log || [HEADER_ROW_WITH_ROUTE] } },
      options.routing || routingSheet()
    ));
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptPropertiesRW(options.props || ROUTED_PROPS),
      DriveApp: mockFolders(options.folders),
      SpreadsheetApp: spreadsheets,
      UrlFetchApp: { fetch: fetchMock },
      console: consoleMock,
    });
    var error = null;
    try { ctx.watchForNewFiles(); } catch (e) { error = e; }
    return { fetchMock: fetchMock, rows: spreadsheets._appended, console: consoleMock, error: error };
  }

  test("without ROUTING_SHEET_ID: only INPUT_FOLDER_ID, and the payload has no route (today's behavior)", () => {
    var result = run({
      props: VALID_PROPS,
      folders: { "folder-123": [makeFile("f1", "a.pdf")] },
      routing: {},
    });
    expect(result.error).toBeNull();
    var sent = payloads(result.fetchMock);
    expect(sent).toHaveLength(2);
    sent.forEach(function (p) {
      expect(p).toEqual({
        fileId: "f1", fileName: "a.pdf", mimeType: "application/pdf",
        submittedByEmail: "", submittedByName: "", contentType: "public_flyer",
      });
    });
    expect(result.rows.every(function (r) { return r.length === HEADER_ROW.length; })).toBe(true);
  });

  test("watches each route's folder and sends its route (plus contentType, for an older Extract)", () => {
    var result = run({
      folders: {
        [ROUTE_IDS.famliIn]: [makeFile("famli-1", "famli.pdf")],
        [ROUTE_IDS.medicaidIn]: [makeFile("med-1", "medicaid.pdf")],
      },
    });
    expect(result.error).toBeNull();
    var byFile = {};
    payloads(result.fetchMock).forEach(function (p) { byFile[p.fileId] = p; });
    expect(byFile["famli-1"].route).toMatchObject({
      path: "Input Documents/FAMLI/Spanish", program: "FAMLI", statutes: true,
      glossary: { sheetId: ROUTE_IDS.glossary, tabs: ["FAMLI Spanish Glossary"] },
      translationPrompt: { docId: ROUTE_IDS.prompt },
      outputFolderId: ROUTE_IDS.out,
    });
    expect(byFile["med-1"].route).toMatchObject({ path: "Input Documents/Medicaid/Spanish", statutes: false, glossary: "none" });
    expect(byFile["med-1"].contentType).toBe("public_flyer");
  });

  test("INPUT_FOLDER_ID stays watched as the default catch-all folder, with no route", () => {
    var result = run({
      folders: {
        "folder-123": [makeFile("default-1", "old.pdf")],
        [ROUTE_IDS.famliIn]: [],
        [ROUTE_IDS.medicaidIn]: [],
      },
    });
    var sent = payloads(result.fetchMock);
    expect(sent.map(function (p) { return p.fileId; })).toEqual(["default-1", "default-1"]);
    sent.forEach(function (p) { expect(p.route).toBeUndefined(); });
    expect(result.rows.every(function (r) { return r.length === HEADER_ROW.length; })).toBe(true);
  });

  test("when a row uses INPUT_FOLDER_ID as its Input, the row's route wins (sent once)", () => {
    var result = run({
      props: Object.assign({}, ROUTED_PROPS, { INPUT_FOLDER_ID: ROUTE_IDS.famliIn }),
      folders: { [ROUTE_IDS.famliIn]: [makeFile("f1", "a.pdf")], [ROUTE_IDS.medicaidIn]: [] },
    });
    var sent = payloads(result.fetchMock);
    expect(sent).toHaveLength(2);
    sent.forEach(function (p) { expect(p.route.path).toBe("Input Documents/FAMLI/Spanish"); });
  });

  test("a row's broken cells fall back to defaults: files are sent, with a warning each run", () => {
    var row = routeRow("Input Documents/Medicaid/Spanish", "Medicaid", ROUTE_IDS.medicaidIn,
      { "Translation Prompt": "Default Flyers", Output: "" });
    var result = run({
      routing: routingSheet([FAMLI_ROUTE_ROW, row]),
      folders: { [ROUTE_IDS.famliIn]: [], [ROUTE_IDS.medicaidIn]: [makeFile("m1", "a.pdf")] },
    });
    var sent = payloads(result.fetchMock);
    expect(sent).toHaveLength(2);
    expect(sent[0].route).toMatchObject({ translationPrompt: null, outputFolderId: null });
    expect(sent[0].route.warnings).toHaveLength(2);
    expect(result.console.warn).toHaveBeenCalledWith(expect.stringContaining(
      "Routing (admin) (Input Documents/Medicaid/Spanish): Output is empty; using the default"));
  });

  test("writes the route's Folder Path to the routePath column (M) when the log has it", () => {
    var result = run({ folders: { [ROUTE_IDS.famliIn]: [makeFile("f1", "a.pdf")], [ROUTE_IDS.medicaidIn]: [] } });
    expect(result.rows).toHaveLength(2);
    result.rows.forEach(function (row) {
      expect(row).toHaveLength(13);
      expect(row[12]).toBe("Input Documents/FAMLI/Spanish");
    });
  });

  test("leaves column M alone when the log has no routePath header (or another column there)", () => {
    [HEADER_ROW, HEADER_ROW.concat(["Notes"])].forEach(function (header) {
      var result = run({
        log: [header],
        folders: { [ROUTE_IDS.famliIn]: [makeFile("f1", "a.pdf")], [ROUTE_IDS.medicaidIn]: [] },
      });
      expect(result.rows).toHaveLength(2);
      result.rows.forEach(function (row) { expect(row).toHaveLength(12); });
    });
  });

  test("files already in the log aren't resent when their folder becomes a route", () => {
    var result = run({
      log: [HEADER_ROW_WITH_ROUTE,
        ["old-1", "old.pdf", new Date(), "triggered", 1, ""],
        ["old-1", "old.pdf", new Date(), "pl-eval-triggered", 1, ""]],
      folders: { [ROUTE_IDS.famliIn]: [makeFile("old-1", "old.pdf")], [ROUTE_IDS.medicaidIn]: [] },
    });
    expect(result.fetchMock).not.toHaveBeenCalled();
  });

  test("a row with problems: its files wait (not sent, not logged as failed) and the run says why", () => {
    var badRow = routeRow("Input Documents/Medicaid/Spanish", "Medicaid", ROUTE_IDS.medicaidIn,
      { Language: "Chinese" });
    var result = run({
      routing: routingSheet([FAMLI_ROUTE_ROW, badRow]),
      folders: {
        [ROUTE_IDS.famliIn]: [makeFile("famli-1", "famli.pdf")],
        [ROUTE_IDS.medicaidIn]: [makeFile("med-1", "a.pdf"), makeFile("med-2", "b.pdf")],
      },
    });
    expect(result.error).toBeNull();
    var sentIds = payloads(result.fetchMock).map(function (p) { return p.fileId; });
    expect(sentIds).toEqual(["famli-1", "famli-1"]);
    expect(result.rows.map(function (r) { return r[0]; })).toEqual(["famli-1", "famli-1"]);
    expect(result.console.error).toHaveBeenCalledWith(expect.stringMatching(
      /^2 file\(s\) in Input Documents\/Medicaid\/Spanish waiting.*row 3.*Language "Chinese" isn't supported/));
  });

  test("a row whose input folder can't be read is reported as not watched", () => {
    var badRow = routeRow("Input Documents/SNAP/Spanish", "SNAP", "x", { Input: "SNAP folder" });
    var result = run({
      routing: routingSheet([FAMLI_ROUTE_ROW, badRow]),
      folders: { [ROUTE_IDS.famliIn]: [] },
    });
    expect(result.error).toBeNull();
    expect(result.console.error).toHaveBeenCalledWith(expect.stringContaining(
      "folder not watched: Routing (admin) row 3 (Input Documents/SNAP/Spanish): Input isn't a Drive folder link"));
  });

  test("linked text (e.g. \"Default Flyers Prompt\" linked to the doc) is read as its link", () => {
    var linked = routeRow("Input Documents/FAMLI/Spanish", "FAMLI", ROUTE_IDS.famliIn, {
      "Translation Prompt": { text: "Default Flyers Prompt", url: DOC_LINK + ROUTE_IDS.prompt + "/edit?tab=t.0" },
      Input: { text: "Link", url: "https://drive.google.com/drive/folders/" + ROUTE_IDS.famliIn },
    });
    var result = run({
      routing: routingSheet([linked, MEDICAID_ROUTE_ROW]),
      folders: { [ROUTE_IDS.famliIn]: [makeFile("f1", "a.pdf")], [ROUTE_IDS.medicaidIn]: [] },
    });
    expect(result.error).toBeNull();
    expect(payloads(result.fetchMock)[0].route.translationPrompt).toEqual({ docId: ROUTE_IDS.prompt });
  });

  test("fails the run, sending nothing, when the routing tab is missing", () => {
    var sheet = routingSheet();
    delete sheet[ROUTING_SHEET_ID]["Routing (admin)"];
    var result = run({ routing: sheet, folders: { [ROUTE_IDS.famliIn]: [makeFile("f1", "a.pdf")] } });
    expect(result.error.message).toContain("has no \"Routing (admin)\" tab");
    expect(result.fetchMock).not.toHaveBeenCalled();
    expect(result.console.error).toHaveBeenCalledWith(expect.stringContaining("Cannot use routing sheet"));
  });

  test("fails the run, sending nothing, when the routing tab is missing a required column", () => {
    var sheet = routingSheet();
    sheet[ROUTING_SHEET_ID]["Routing (admin)"] = [["Folder Path", "Program"], ["x", "y"]];
    var result = run({ routing: sheet, folders: {} });
    expect(result.error.message).toContain("missing columns");
    expect(result.fetchMock).not.toHaveBeenCalled();
  });

  test("gave-up rows record the route too", () => {
    var failed = function (status) { return ["f1", "a.pdf", new Date(), status, 1, "HTTP 503"]; };
    var result = run({
      log: [HEADER_ROW_WITH_ROUTE, failed("failed"), failed("failed"), failed("failed"),
        ["f1", "a.pdf", new Date(), "pl-eval-triggered", 1, ""]],
      folders: { [ROUTE_IDS.famliIn]: [makeFile("f1", "a.pdf")], [ROUTE_IDS.medicaidIn]: [] },
    });
    expect(result.fetchMock).not.toHaveBeenCalled();
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0][3]).toBe("extract-gave-up");
    expect(result.rows[0][12]).toBe("Input Documents/FAMLI/Spanish");
  });
});

describe("activeModelSignature_", () => {
  test("fingerprints only active, drift-relevant models, sorted", () => {
    var ctx = loadOrchestrator({ SpreadsheetApp: mockSheet(CONFIG_ROWS) });
    expect(ctx.activeModelSignature_("cfg-sheet")).toBe(EXPECTED_SIGNATURE);
  });

  test("returns empty string when only a header row", () => {
    var ctx = loadOrchestrator({ SpreadsheetApp: mockSheet([CONFIG_HEADER]) });
    expect(ctx.activeModelSignature_("cfg-sheet")).toBe("");
  });

  test("throws when required columns are missing", () => {
    var ctx = loadOrchestrator({
      SpreadsheetApp: mockSheet([["role", "provider"], ["translate", "anthropic"]]),
    });
    expect(() => ctx.activeModelSignature_("cfg-sheet")).toThrow("role/provider/model/active");
  });

  test("is order-insensitive to columns", () => {
    var reordered = [
      ["active", "model", "provider", "role"],
      ["YES", "claude-opus-4-8", "anthropic", "translate"],
    ];
    var ctx = loadOrchestrator({ SpreadsheetApp: mockSheet(reordered) });
    expect(ctx.activeModelSignature_("cfg-sheet")).toBe("translate:anthropic:claude-opus-4-8");
  });
});

describe("callDriftEval_", () => {
  test("succeeds on 202 and sends trigger + identity token", () => {
    var fetchMock = acceptedFetch();
    var ctx = loadOrchestrator({ UrlFetchApp: { fetch: fetchMock } });

    var result = ctx.callDriftEval_("https://drift.example.com", "model_change");

    expect(result.success).toBe(true);
    var options = fetchMock.mock.calls[0][1];
    expect(JSON.parse(options.payload).trigger).toBe("model_change");
    expect(options.headers.Authorization).toBe("Bearer fake-token");
  });

  test("fails on non-202 with error detail", () => {
    var ctx = loadOrchestrator({
      UrlFetchApp: {
        fetch: jest.fn().mockReturnValue({
          getResponseCode: jest.fn().mockReturnValue(500),
          getContentText: jest.fn().mockReturnValue("boom"),
        }),
      },
    });

    var result = ctx.callDriftEval_("https://drift.example.com", "model_change");
    expect(result.success).toBe(false);
    expect(result.error).toContain("HTTP 500");
  });
});

describe("onConfigEdit", () => {
  test("skips when trigger properties are unset", () => {
    var fetchMock = acceptedFetch();
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptPropertiesRW({}),
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.onConfigEdit({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("no-op when the active model set is unchanged", () => {
    var fetchMock = acceptedFetch();
    var props = mockScriptPropertiesRW(
      Object.assign({}, TRIGGER_PROPS, { LAST_ACTIVE_MODEL_SIGNATURE: EXPECTED_SIGNATURE })
    );
    var ctx = loadOrchestrator({
      PropertiesService: props,
      SpreadsheetApp: mockSheet(CONFIG_ROWS),
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.onConfigEdit({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("triggers drift and stores the new signature when the set changes", () => {
    var fetchMock = acceptedFetch();
    var props = mockScriptPropertiesRW(
      Object.assign({}, TRIGGER_PROPS, { LAST_ACTIVE_MODEL_SIGNATURE: "stale-sig" })
    );
    var ctx = loadOrchestrator({
      PropertiesService: props,
      SpreadsheetApp: mockSheet(CONFIG_ROWS),
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.onConfigEdit({});

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://drift.example.com");
    expect(JSON.parse(fetchMock.mock.calls[0][1].payload).trigger).toBe("model_change");
    expect(props._props.setProperty).toHaveBeenCalledWith(
      "LAST_ACTIVE_MODEL_SIGNATURE", EXPECTED_SIGNATURE
    );
  });

  test("does not store the signature when the drift call fails", () => {
    var failingFetch = jest.fn().mockReturnValue({
      getResponseCode: jest.fn().mockReturnValue(500),
      getContentText: jest.fn().mockReturnValue("boom"),
    });
    var props = mockScriptPropertiesRW(
      Object.assign({}, TRIGGER_PROPS, { LAST_ACTIVE_MODEL_SIGNATURE: "stale-sig" })
    );
    var ctx = loadOrchestrator({
      PropertiesService: props,
      SpreadsheetApp: mockSheet(CONFIG_ROWS),
      UrlFetchApp: { fetch: failingFetch },
    });

    ctx.onConfigEdit({});

    expect(failingFetch).toHaveBeenCalledTimes(1);
    expect(props._props.setProperty).not.toHaveBeenCalled();
    expect(props._store.LAST_ACTIVE_MODEL_SIGNATURE).toBe("stale-sig");
  });
});

describe("runWeeklyDrift", () => {
  test("POSTs the drift eval with the weekly trigger", () => {
    var fetchMock = acceptedFetch();
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptProperties({ EVAL_DRIFT_FUNCTION_URL: "https://drift.example.com" }),
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.runWeeklyDrift();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://drift.example.com");
    expect(JSON.parse(fetchMock.mock.calls[0][1].payload).trigger).toBe("weekly");
  });

  test("skips when EVAL_DRIFT_FUNCTION_URL is unset", () => {
    var fetchMock = acceptedFetch();
    var ctx = loadOrchestrator({
      PropertiesService: mockScriptProperties({}),
      UrlFetchApp: { fetch: fetchMock },
    });

    ctx.runWeeklyDrift();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
