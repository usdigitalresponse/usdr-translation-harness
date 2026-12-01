// Translate and routes: the routing-sheet row saved in the extraction JSON by
// Extract ("route"). With one, Translate uses its prompt, glossary tabs,
// statutes setting and output folder; a missing or unreadable piece falls back
// to the default (today's env-var setting) with a note. Without one, everything
// is as before.

jest.mock("../translate/loaders.js", () => {
  const path = require("path");
  return {
    loadDoc: jest.fn(),
    loadDocById: jest.fn(),
    loadSheetTable: jest.fn(),
    loadSheetTableById: jest.fn(),
    loadExtractionJson: jest.fn(),
    loadConfig: jest.fn(),
    loadSettings: jest.fn().mockResolvedValue({
      green_max_pages: 2, yellow_max_pages: 5, green_max_blocks: 120, yellow_max_blocks: 200,
      words_per_page: 500, eval_rerun_limit: 100,
    }),
    loadStatutes: jest.fn(),
    loadStatuteUrls: jest.fn().mockReturnValue({ "§ 8.3-701": "https://example.test/701" }),
    writeOutput: jest.fn(),
    logTranslationResult: jest.fn().mockResolvedValue(),
    stripExtension: (fileName) => path.parse(fileName).name,
  };
});
jest.mock("../translate/doc-writer.js", () => ({
  ...jest.requireActual("../translate/doc-writer.js"),
  createTranslationDoc: jest.fn().mockResolvedValue("doc-id"),
}));
jest.mock("../translate/notifier.js", () => ({
  ...jest.requireActual("../translate/notifier.js"),
  notifyDocCreated: jest.fn().mockResolvedValue(),
  notifyDocFailed: jest.fn().mockResolvedValue(),
  notifyTranslationFailed: jest.fn().mockResolvedValue(),
}));
jest.mock("../translate/llm.js", () => ({ ...jest.requireActual("../translate/llm.js"), callLlm: jest.fn() }));

const {
  loadDoc, loadDocById, loadSheetTable, loadSheetTableById, loadExtractionJson, loadConfig, loadStatutes,
  writeOutput,
} = require("../translate/loaders.js");
const { createTranslationDoc } = require("../translate/doc-writer.js");
const { moveToOutputFolder } = jest.requireActual("../translate/doc-writer.js");
const { callLlm } = require("../translate/llm.js");
const {
  buildTranslationPrompt, GLOSSARY_COLUMNS, DOCUMENT_FIT_INSTRUCTION, ROUTE_FIT_INSTRUCTION,
} = require("../translate/prompt-assembly.js");
const { translate } = require("../translate/index.js");

// Real errors, as googleapis (Drive, Docs, Sheets) throws them
const { GaxiosError } = jest.requireActual("../translate/node_modules/googleapis/node_modules/gaxios");
const googleApiError = (status, reason) => new GaxiosError(`HTTP ${status}`, {}, {
  status, statusText: `HTTP ${status}`, headers: {}, config: {},
  // Google APIs put the reason here (e.g. a 403 rate limit: userRateLimitExceeded)
  data: reason ? { error: { code: status, errors: [{ domain: "usageLimits", reason }] } } : {},
});

const GLOSSARY_HEADERS = Object.values(GLOSSARY_COLUMNS);
const glossaryTable = (term, spanish) => ({
  headers: GLOSSARY_HEADERS,
  rows: [{ [GLOSSARY_COLUMNS.ENGLISH_TERM]: term, [GLOSSARY_COLUMNS.APPROVED_SPANISH]: spanish }],
});

const ROUTE = {
  path: "Input Documents/Child Support/Spanish/Flyers",
  program: "Child Support",
  language: "Spanish",
  contentType: "Flyers",
  audience: "Default",
  fitDescription: "Public-facing child support flyers",
  statutes: false,
  extractionPrompt: { docId: "routeExtractPromptDoc0001" },
  translationPrompt: { docId: "routeFlyerPromptDoc000001" },
  rubric: { docId: "routeRubricDoc00000000001" },
  glossary: { sheetId: "routeGlossarySheet0000001", tabs: ["Child Support Spanish Glossary"] },
  inputFolderId: "routeInputFolder000000001",
  outputFolderId: "routeOutputFolder00000001",
  warnings: [],
};
const BLOCKS = [{ id: "b01", text: "Child support", translate: true }];

function extraction(route) {
  return { blocks: BLOCKS, ...(route && { route }) };
}

beforeEach(() => {
  jest.clearAllMocks();
  loadDoc.mockResolvedValue("DEFAULT PROMPT");
  loadDocById.mockResolvedValue("ROUTE PROMPT");
  loadSheetTable.mockResolvedValue(glossaryTable("family leave", "licencia familiar"));
  loadSheetTableById.mockResolvedValue(glossaryTable("arrears", "deuda acumulada"));
  loadStatutes.mockResolvedValue([{ section: "§ 8.3-701", body: "Claims for benefits." }]);
  jest.spyOn(console, "log").mockImplementation();
  jest.spyOn(console, "warn").mockImplementation();
  jest.spyOn(console, "error").mockImplementation();
});
afterEach(() => jest.restoreAllMocks());

describe("buildTranslationPrompt without a route (today's behavior)", () => {
  test("default prompt, default glossary, statutes on; no route, no fallbacks", async () => {
    loadExtractionJson.mockResolvedValue(extraction(null));
    const result = await buildTranslationPrompt("x");
    expect(loadDoc).toHaveBeenCalledWith("TRANSLATION_PROMPT_DOC_ID");
    expect(loadDocById).not.toHaveBeenCalled();
    expect(loadSheetTableById).not.toHaveBeenCalled();
    expect(result.prompt).toContain("DEFAULT PROMPT");
    expect(result.prompt).toContain("family leave");
    expect(result.prompt).toContain("<statutes>");
    expect(result).toMatchObject({ route: null, routeFallbacks: [], statutesIncluded: true });
  });
});

describe("buildTranslationPrompt with a route", () => {
  test("uses the route's prompt, glossary tab and statutes setting", async () => {
    loadExtractionJson.mockResolvedValue(extraction(ROUTE));
    const result = await buildTranslationPrompt("x");
    expect(loadDocById).toHaveBeenCalledWith("routeFlyerPromptDoc000001");
    expect(loadDoc).not.toHaveBeenCalled();
    expect(loadSheetTableById).toHaveBeenCalledWith("routeGlossarySheet0000001", "'Child Support Spanish Glossary'!A:I");
    expect(loadSheetTable).not.toHaveBeenCalled();
    expect(result.prompt).toContain("ROUTE PROMPT");
    expect(result.prompt).toContain("arrears");
    expect(result.prompt).not.toContain("family leave");
    expect(result.prompt).not.toContain("<statutes>");
    expect(result).toMatchObject({ route: ROUTE, routeFallbacks: [], statutesIncluded: false });
  });

  test("statutes YES on the route includes them", async () => {
    loadExtractionJson.mockResolvedValue(extraction({ ...ROUTE, statutes: true }));
    const { prompt } = await buildTranslationPrompt("x");
    expect(prompt).toContain("<statutes>");
  });

  test("statutes null (not YES / NO in the sheet) uses the default", async () => {
    loadExtractionJson.mockResolvedValue(extraction({ ...ROUTE, statutes: null }));
    const { prompt, statutesIncluded } = await buildTranslationPrompt("x");
    expect(statutesIncluded).toBe(true);
    expect(prompt).toContain("<statutes>");
  });

  test("no Glossary Tabs reads the first tab", async () => {
    loadExtractionJson.mockResolvedValue(extraction({ ...ROUTE, glossary: { sheetId: "sheet-1", tabs: [] } }));
    await buildTranslationPrompt("x");
    expect(loadSheetTableById).toHaveBeenCalledWith("sheet-1", "A:I");
  });

  test("several Glossary Tabs are combined in order; quotes in tab names are escaped", async () => {
    loadSheetTableById
      .mockResolvedValueOnce(glossaryTable("arrears", "deuda acumulada"))
      .mockResolvedValueOnce(glossaryTable("NCP", "padre/madre sin custodia"));
    loadExtractionJson.mockResolvedValue(extraction({
      ...ROUTE, glossary: { sheetId: "sheet-1", tabs: ["Terms", "Parents' terms"] },
    }));
    const { prompt, promptMetrics } = await buildTranslationPrompt("x");
    expect(loadSheetTableById.mock.calls.map((c) => c[1])).toEqual(["'Terms'!A:I", "'Parents'' terms'!A:I"]);
    expect(prompt.indexOf("arrears")).toBeLessThan(prompt.indexOf("NCP"));
    expect(promptMetrics.glossary_entries).toBe(2);
  });

  test("glossary N/A means no glossary at all (not the default)", async () => {
    loadExtractionJson.mockResolvedValue(extraction({ ...ROUTE, glossary: "none" }));
    const { prompt, routeFallbacks } = await buildTranslationPrompt("x");
    expect(prompt).not.toContain("<glossary>");
    expect(loadSheetTable).not.toHaveBeenCalled();
    expect(loadSheetTableById).not.toHaveBeenCalled();
    expect(routeFallbacks).toEqual([]);
  });
});

describe("document fit: judged against the route's description", () => {
  const fitSection = (prompt) => prompt.slice(prompt.indexOf("<document_fit>"), prompt.indexOf("</document_fit>"));

  test("with a route: its program, content type and Fit Description; a Default audience is left out", async () => {
    loadExtractionJson.mockResolvedValue(extraction(ROUTE));
    const { prompt, promptForBlocks } = await buildTranslationPrompt("x");
    const fit = fitSection(prompt);
    expect(fit).toContain("This document was submitted for program: Child Support, content type: Flyers.");
    expect(fit).toContain("Documents that belong here: Public-facing child support flyers");
    expect(fit).not.toContain("audience: Default");
    expect(fit).toContain(ROUTE_FIT_INSTRUCTION);
    expect(fitSection(promptForBlocks([]))).toBe(fit);  // every chunk asks the same
  });

  test("a specific audience is included", async () => {
    loadExtractionJson.mockResolvedValue(extraction({ ...ROUTE, audience: "Employers" }));
    const { prompt } = await buildTranslationPrompt("x");
    expect(fitSection(prompt)).toContain("content type: Flyers, audience: Employers.");
  });

  test("only a Fit Description, or only a program, is enough", async () => {
    const bare = { ...ROUTE, program: "", contentType: "", audience: "" };
    loadExtractionJson.mockResolvedValue(extraction(bare));
    let fit = fitSection((await buildTranslationPrompt("x")).prompt);
    expect(fit).not.toContain("This document was submitted for");
    expect(fit).toContain("Documents that belong here: Public-facing child support flyers");

    loadExtractionJson.mockResolvedValue(extraction({ ...bare, program: "Medicaid", fitDescription: "" }));
    fit = fitSection((await buildTranslationPrompt("x")).prompt);
    expect(fit).toContain("This document was submitted for program: Medicaid.");
    expect(fit).not.toContain("Documents that belong here");
  });

  test("without a route, or a route that says nothing about fit: today's instruction", async () => {
    loadExtractionJson.mockResolvedValue(extraction(null));
    expect(fitSection((await buildTranslationPrompt("x")).prompt)).toContain(DOCUMENT_FIT_INSTRUCTION);

    loadExtractionJson.mockResolvedValue(extraction({
      ...ROUTE, program: "", contentType: "", audience: "General", fitDescription: "  ",
    }));
    const fit = fitSection((await buildTranslationPrompt("x")).prompt);
    expect(fit).toContain(DOCUMENT_FIT_INSTRUCTION);
    expect(fit).not.toContain(ROUTE_FIT_INSTRUCTION);
  });
});

describe("translationPromptDocId: the prompt doc actually used", () => {
  const DEFAULT_PROMPT_DOC = "defaultPromptDoc000000001";
  beforeEach(() => { process.env.TRANSLATION_PROMPT_DOC_ID = DEFAULT_PROMPT_DOC; });
  afterEach(() => { process.env.TRANSLATION_PROMPT_DOC_ID = ""; });

  test("the route's prompt doc when it was read", async () => {
    loadExtractionJson.mockResolvedValue(extraction(ROUTE));
    expect((await buildTranslationPrompt("x")).translationPromptDocId).toBe("routeFlyerPromptDoc000001");
  });

  test("the default doc without a route, or when the route's prompt couldn't be read", async () => {
    loadExtractionJson.mockResolvedValue(extraction(null));
    expect((await buildTranslationPrompt("x")).translationPromptDocId).toBe(DEFAULT_PROMPT_DOC);
    loadDocById.mockRejectedValue(googleApiError(404));
    loadExtractionJson.mockResolvedValue(extraction(ROUTE));
    expect((await buildTranslationPrompt("x")).translationPromptDocId).toBe(DEFAULT_PROMPT_DOC);
  });
});

describe("buildTranslationPrompt fallbacks", () => {
  test("a route with no prompt or glossary (blank in the sheet) uses the defaults, with notes", async () => {
    loadExtractionJson.mockResolvedValue(extraction({ ...ROUTE, translationPrompt: null, glossary: null }));
    const { prompt, routeFallbacks } = await buildTranslationPrompt("x");
    expect(prompt).toContain("DEFAULT PROMPT");
    expect(prompt).toContain("family leave");
    expect(routeFallbacks).toEqual([
      "The route has no translation prompt; used the default (TRANSLATION_PROMPT_DOC_ID).",
      "The route has no glossary; used the default glossary.",
    ]);
  });

  test("an unreadable route prompt falls back to the default, with a note", async () => {
    loadDocById.mockRejectedValue(googleApiError(404));
    loadExtractionJson.mockResolvedValue(extraction(ROUTE));
    const { prompt, routeFallbacks } = await buildTranslationPrompt("x");
    expect(prompt).toContain("DEFAULT PROMPT");
    expect(routeFallbacks).toEqual([
      "The route's translation prompt (routeFlyerPromptDoc000001) couldn't be read (HTTP 404); " +
        "used the default (TRANSLATION_PROMPT_DOC_ID).",
    ]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("Route Input Documents/Child Support"));
  });

  test("an unreadable glossary tab falls back to the default glossary, with a note", async () => {
    loadSheetTableById.mockRejectedValue(googleApiError(400));  // e.g. a tab that doesn't exist
    loadExtractionJson.mockResolvedValue(extraction(ROUTE));
    const { prompt, routeFallbacks } = await buildTranslationPrompt("x");
    expect(prompt).toContain("family leave");
    expect(routeFallbacks).toEqual([
      "The route's glossary (routeGlossarySheet0000001) couldn't be read (HTTP 400); used the default glossary.",
    ]);
  });

  test("a temporary error on the route's prompt is rethrown (Pub/Sub retry), not a fallback", async () => {
    loadDocById.mockRejectedValue(googleApiError(503));
    loadExtractionJson.mockResolvedValue(extraction(ROUTE));
    await expect(buildTranslationPrompt("x")).rejects.toThrow("HTTP 503");
    expect(loadDoc).not.toHaveBeenCalled();
  });

  test("a 403 rate limit on the route's prompt is temporary (rethrown), not a fallback", async () => {
    loadDocById.mockRejectedValue(googleApiError(403, "userRateLimitExceeded"));
    loadExtractionJson.mockResolvedValue(extraction(ROUTE));
    await expect(buildTranslationPrompt("x")).rejects.toThrow("HTTP 403");
    expect(loadDoc).not.toHaveBeenCalled();
  });

  test("a 403 permission error on the route's prompt falls back", async () => {
    loadDocById.mockRejectedValue(googleApiError(403, "insufficientFilePermissions"));
    loadExtractionJson.mockResolvedValue(extraction(ROUTE));
    const { routeFallbacks } = await buildTranslationPrompt("x");
    expect(routeFallbacks[0]).toContain("couldn't be read (HTTP 403)");
  });

  test("a temporary error on the route's glossary is rethrown", async () => {
    loadSheetTableById.mockRejectedValue(googleApiError(429));
    loadExtractionJson.mockResolvedValue(extraction(ROUTE));
    await expect(buildTranslationPrompt("x")).rejects.toThrow("HTTP 429");
  });

  test("if the default prompt can't be read either, prompt assembly fails as today", async () => {
    loadDocById.mockRejectedValue(googleApiError(404));
    loadDoc.mockRejectedValue(googleApiError(404));
    loadExtractionJson.mockResolvedValue(extraction(ROUTE));
    await expect(buildTranslationPrompt("x")).rejects.toThrow("HTTP 404");
  });
});

describe("translate: the route in the translation JSON and the output folder", () => {
  const ONE_MODEL = { models: [{ role: "translate", provider: "anthropic", model: "claude", active: true }] };
  const res = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

  beforeEach(() => {
    loadConfig.mockResolvedValue(ONE_MODEL);
    callLlm.mockResolvedValue({
      text: JSON.stringify({ blocks: [{ id: "b01", translated_text: "Manutención" }] }),
      usage: { input_tokens: 1, output_tokens: 1, duration_ms: 1 },
    });
    writeOutput.mockResolvedValue("translation-json-id");
    process.env.DRIVE_TRANSLATION_DOC_FOLDER_ID = "defaultOutputFolder000001";
  });
  afterEach(() => { process.env.DRIVE_TRANSLATION_DOC_FOLDER_ID = ""; });

  const savedTranslation = () => writeOutput.mock.calls.at(-1)[1];

  test("saves the route and uses its output folder (default as the fallback)", async () => {
    loadExtractionJson.mockResolvedValue(extraction(ROUTE));
    await translate({ body: { extractionFileId: "x", sourceFileName: "a.pdf", sourceFileId: "src" } }, res());
    expect(savedTranslation().route).toEqual(ROUTE);
    expect(savedTranslation().routeFallbacks).toBeUndefined();
    // Statutes off on the route: no statute links for the add-on either
    expect(savedTranslation().statute_urls).toBeUndefined();
    expect(createTranslationDoc.mock.calls[0][0]).toMatchObject({
      outputFolderId: "routeOutputFolder00000001", fallbackFolderId: "defaultOutputFolder000001",
    });
  });

  test("records fallbacks; a route without an output folder uses the default", async () => {
    loadExtractionJson.mockResolvedValue(extraction({ ...ROUTE, outputFolderId: null, translationPrompt: null }));
    await translate({ body: { extractionFileId: "x", sourceFileName: "a.pdf", sourceFileId: "src" } }, res());
    expect(savedTranslation().routeFallbacks).toEqual([
      "The route has no translation prompt; used the default (TRANSLATION_PROMPT_DOC_ID).",
    ]);
    expect(createTranslationDoc.mock.calls[0][0].outputFolderId).toBe("defaultOutputFolder000001");
  });

  test("no route: no route keys, default output folder, statute links as today", async () => {
    loadExtractionJson.mockResolvedValue(extraction(null));
    await translate({ body: { extractionFileId: "x", sourceFileName: "a.pdf", sourceFileId: "src" } }, res());
    expect(savedTranslation()).not.toHaveProperty("route");
    expect(savedTranslation()).not.toHaveProperty("routeFallbacks");
    expect(savedTranslation().statute_urls).toEqual({ "§ 8.3-701": "https://example.test/701" });
    expect(createTranslationDoc.mock.calls[0][0].outputFolderId).toBe("defaultOutputFolder000001");
  });
});

describe("moveToOutputFolder", () => {
  function drive(updateErrors = {}) {
    return {
      files: {
        get: jest.fn().mockResolvedValue({ data: { parents: ["staging"] } }),
        update: jest.fn(async ({ addParents }) => {
          if (updateErrors[addParents]) throw updateErrors[addParents];
          return {};
        }),
      },
    };
  }

  test("moves the doc to the output folder", async () => {
    const d = drive();
    await moveToOutputFolder(d, "doc", "routeOut", "defaultOut");
    expect(d.files.update.mock.calls.map((c) => c[0].addParents)).toEqual(["routeOut"]);
  });

  test.each([404, 403])("a route folder that's missing or not shared (%i) falls back to the default", async (status) => {
    const d = drive({ routeOut: googleApiError(status) });
    await moveToOutputFolder(d, "doc", "routeOut", "defaultOut");
    expect(d.files.update.mock.calls.map((c) => c[0].addParents)).toEqual(["routeOut", "defaultOut"]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("Output folder routeOut couldn't be used"));
  });

  test("a 403 rate limit isn't a fallback (rethrown; the doc step is retried)", async () => {
    const d = drive({ routeOut: googleApiError(403, "userRateLimitExceeded") });
    await expect(moveToOutputFolder(d, "doc", "routeOut", "defaultOut")).rejects.toThrow("HTTP 403");
    expect(d.files.update).toHaveBeenCalledTimes(1);
  });

  test("other errors, or no different fallback, fail as before", async () => {
    await expect(moveToOutputFolder(drive({ routeOut: googleApiError(500) }), "doc", "routeOut", "defaultOut"))
      .rejects.toThrow("HTTP 500");
    await expect(moveToOutputFolder(drive({ defaultOut: googleApiError(404) }), "doc", "defaultOut", "defaultOut"))
      .rejects.toThrow("HTTP 404");
  });
});
