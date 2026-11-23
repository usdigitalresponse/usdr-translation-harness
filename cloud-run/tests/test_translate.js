const { StatusCodes } = require("../translate/node_modules/http-status-codes");

const { translate, parseInput } = require("../translate/index.js");
const { REASONS } = require("../translate/failure-reasons.js");
const {
  formatGlossaryEntry,
  formatGlossary,
  formatStatutes,
  buildTranslationPrompt,
  buildGlossary,
  GLOSSARY_COLUMNS,
  DOCUMENT_FIT_INSTRUCTION,
} = require("../translate/prompt-assembly.js");
const claudeSchema = require("../translate/translation-schema-claude.json");
const geminiSchema = require("../translate/translation-schema-gemini.json");

// The glossary sheet's header row, as the pipeline expects it
const GLOSSARY_HEADERS = Object.values(GLOSSARY_COLUMNS);
const EMPTY_GLOSSARY = { headers: GLOSSARY_HEADERS, rows: [] };

/** A glossary sheet table with the expected headers and these rows. */
function glossaryTable(rows) {
  return { headers: GLOSSARY_HEADERS, rows };
}

/** Structured input-problem logs (glossary etc.) captured by a console.log spy. */
function inputProblems(logSpy) {
  return logSpy.mock.calls
    .map((c) => { try { return JSON.parse(c[0]); } catch { return null; } })
    .filter((e) => e && e.input_problem);
}
const {
  loadTranslationSchema,
  PROVIDER_ANTHROPIC,
  PROVIDER_GOOGLE,
} = require("../translate/llm.js");

// --- Mock loaders so tests don't hit Google APIs ---

jest.mock("../translate/loaders.js", () => {
  const path = require("path");
  return {
    loadDoc: jest.fn(),
    loadSheetTable: jest.fn(),
    loadExtractionJson: jest.fn(),
    loadConfig: jest.fn(),
    loadSettings: jest.fn().mockResolvedValue({ green_max_pages: 2, yellow_max_pages: 5, green_max_blocks: 120, yellow_max_blocks: 200, words_per_page: 500, eval_rerun_limit: 100 }),
    loadStatutes: jest.fn().mockResolvedValue([]),
    loadStatuteUrls: jest.fn().mockReturnValue({}),
    writeOutput: jest.fn(),
    logTranslationResult: jest.fn().mockResolvedValue(),
    stripExtension: (fileName) => path.parse(fileName).name,
  };
});

jest.mock("../translate/doc-writer.js", () => ({
  createTranslationDoc: jest.fn().mockResolvedValue("mock-doc-id"),
}));

jest.mock("../translate/notifier.js", () => ({
  ...jest.requireActual("../translate/notifier.js"),
  notifyDocCreated: jest.fn().mockResolvedValue(),
  notifyDocFailed: jest.fn().mockResolvedValue(),
  notifyTranslationFailed: jest.fn().mockResolvedValue(),
}));

const { createTranslationDoc } = require("../translate/doc-writer.js");
const { notifyDocCreated, notifyTranslationFailed } = require("../translate/notifier.js");

// Real error objects from the libraries Translate uses, not hand-built fakes:
// googleapis (Drive, Docs, Sheets) throws its own gaxios copy's errors, and the
// Claude SDK's errors don't set err.name.
const { GaxiosError } = jest.requireActual("../translate/node_modules/googleapis/node_modules/gaxios");
const Anthropic = jest.requireActual("../translate/node_modules/@anthropic-ai/sdk");

/** A Google API HTTP error, as googleapis throws it. */
const googleApiError = (status, message = `HTTP ${status}`) =>
  new GaxiosError(message, {}, { status, statusText: message, headers: {}, data: {}, config: {} });
/** A Google API network failure (gaxios copies the cause's code). */
const googleNetworkError = (code) =>
  new GaxiosError("request failed", {}, undefined, Object.assign(new Error(code), { code }));
/** A Claude API status error, as the SDK throws it. */
const claudeStatusError = (status) => Anthropic.APIError.generate(status, { type: "error" }, "error", new Headers());

const {
  loadDoc,
  loadSheetTable,
  loadExtractionJson,
  loadConfig,
  loadStatutes,
  writeOutput,
  logTranslationResult,
} = require("../translate/loaders.js");

// --- Mock llm so tests don't call real LLMs ---

jest.mock("../translate/llm.js", () => {
  const actual = jest.requireActual("../translate/llm.js");
  return {
    ...actual,
    callLlm: jest.fn(),
  };
});

const { callLlm } = require("../translate/llm.js");

// --- parseInput ---

// A model response that translates the single block b01 used by these tests
const HOLA_TRANSLATION = JSON.stringify({ blocks: [{ id: "b01", translated_text: "Hola" }] });

describe("parseInput", () => {
  test("returns body as-is for direct HTTP call", () => {
    const body = { extractionFileId: "abc", sourceFileName: "test.pdf" };
    expect(parseInput(body)).toEqual(body);
  });

  test("returns body as-is when message has no data", () => {
    const body = { message: {}, extractionFileId: "abc" };
    expect(parseInput(body)).toEqual(body);
  });

  test("decodes Pub/Sub push envelope", () => {
    const payload = { extractionFileId: "abc", sourceFileName: "test.pdf" };
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64");
    const body = { message: { data: encoded } };

    expect(parseInput(body)).toEqual(payload);
  });

  test("throws on invalid base64 JSON in Pub/Sub envelope", () => {
    const encoded = Buffer.from("not json").toString("base64");
    const body = { message: { data: encoded } };

    expect(() => parseInput(body)).toThrow();
  });
});

// --- translate (HTTP handler) ---

describe("translate", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function mockRes() {
    return {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
  }

  test("returns 204 when body is empty", async () => {
    const res = mockRes();
    await translate({ body: {} }, res);

    expect(res.status).toHaveBeenCalledWith(StatusCodes.NO_CONTENT);
  });

  test("returns 204 when extractionFileId is missing", async () => {
    const res = mockRes();
    await translate({ body: { sourceFileName: "test.pdf" } }, res);

    expect(res.status).toHaveBeenCalledWith(StatusCodes.NO_CONTENT);
  });

  test("returns 204 for invalid Pub/Sub envelope", async () => {
    const res = mockRes();
    const encoded = Buffer.from("not json").toString("base64");
    await translate({ body: { message: { data: encoded } } }, res);

    expect(res.status).toHaveBeenCalledWith(StatusCodes.NO_CONTENT);
  });

  test("prompt assembly failure that won't fix itself: recorded, notified, not retried", async () => {
    loadExtractionJson.mockRejectedValue(new Error("TRANSLATION_PROMPT_DOC_ID not set in .env"));

    const res = mockRes();
    await translate(
      { body: { extractionFileId: "file123", sourceFileName: "test.pdf", sourceFileId: "src456" } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(StatusCodes.OK);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      status: "failed", retry: false, error: expect.stringContaining("Prompt assembly failed"),
    }));
    expect(logTranslationResult).toHaveBeenCalledWith("src456", "test.pdf",
      expect.objectContaining({ status: "failed", error: expect.stringContaining("Prompt assembly failed") }));
    expect(notifyTranslationFailed).toHaveBeenCalledWith(expect.objectContaining({ sourceFileName: "test.pdf" }));
  });

  test("temporary Google API failure during prompt assembly: 500 so Pub/Sub retries", async () => {
    loadExtractionJson.mockRejectedValue(googleApiError(503, "Backend Error"));

    const res = mockRes();
    await translate({ body: { extractionFileId: "file123", sourceFileName: "test.pdf" } }, res);

    expect(res.status).toHaveBeenCalledWith(StatusCodes.INTERNAL_SERVER_ERROR);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ retry: true }));
    expect(notifyTranslationFailed).not.toHaveBeenCalled();
  });

  test("Google API errors that won't fix themselves (not found, no access) aren't retried", async () => {
    loadExtractionJson.mockRejectedValue(googleApiError(404, "File not found"));

    const res = mockRes();
    await translate({ body: { extractionFileId: "file123", sourceFileName: "test.pdf" } }, res);

    expect(res.status).toHaveBeenCalledWith(StatusCodes.OK);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ retry: false }));
  });

  test("config loading failure that won't fix itself: recorded, not retried", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadConfig.mockRejectedValue(new Error("Config sheet not found"));

    const res = mockRes();
    await translate(
      { body: { extractionFileId: "file123", sourceFileName: "test.pdf" } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(StatusCodes.OK);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      retry: false, error: expect.stringContaining("Failed to load model config"),
    }));
  });

  test("temporary failure loading config: 500 so Pub/Sub retries", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadConfig.mockRejectedValue(googleNetworkError("ECONNRESET"));

    const res = mockRes();
    await translate({ body: { extractionFileId: "file123", sourceFileName: "test.pdf" } }, res);

    expect(res.status).toHaveBeenCalledWith(StatusCodes.INTERNAL_SERVER_ERROR);
  });

  test("no active translate models: recorded, not retried", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadConfig.mockResolvedValue({
      models: [{ role: "extract", provider: "anthropic", model: "claude-sonnet-4-6", active: true }],
    });

    const res = mockRes();
    await translate(
      { body: { extractionFileId: "file123", sourceFileName: "test.pdf" } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(StatusCodes.OK);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ retry: false, error: expect.stringContaining("No active translate models") })
    );
  });

  test("calls LLM and returns translations for valid direct call", async () => {
    const extractionJson = { blocks: [{ id: "b01", text: "Hello", translate: true }] };
    const basePrompt = "Translate the following.";

    loadExtractionJson.mockResolvedValue(extractionJson);
    loadDoc.mockResolvedValue(basePrompt);
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadConfig.mockResolvedValue({
      models: [{ role: "translate", provider: "anthropic", model: "claude-sonnet-4-6", active: true }],
    });
    callLlm.mockResolvedValue({ text: HOLA_TRANSLATION, usage: { input_tokens: 100, output_tokens: 50, duration_ms: 1500 } });
    writeOutput.mockResolvedValue("output-file-id");

    const res = mockRes();
    await translate(
      { body: { extractionFileId: "file123", sourceFileName: "test.pdf", sourceFileId: "src456" } },
      res
    );

    expect(callLlm).toHaveBeenCalledWith("anthropic", "claude-sonnet-4-6", expect.any(String),
      { effort: undefined });
    expect(writeOutput).toHaveBeenCalledWith("test_anthropic_claude-sonnet-4-6.json", {
      ...JSON.parse(HOLA_TRANSLATION),
      sourceFileId: "src456",
      extractionFileId: "file123",
      contentType: "public_flyer",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      size: { blocks: 1 },  // an extraction made before Extract's size check: just the count
    });
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "ok",
        extractionFileId: "file123",
        sourceFileName: "test.pdf",
        translations: [
          expect.objectContaining({
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            outputFileId: "output-file-id",
            status: "translated",
          }),
        ],
      })
    );
  });

  test("runs multiple active models in parallel", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadConfig.mockResolvedValue({
      models: [
        { role: "translate", provider: "anthropic", model: "claude-sonnet-4-6", active: true },
        { role: "translate", provider: "google", model: "gemini-3.1-pro-preview", active: true },
        { role: "translate", provider: "google", model: "gemini-3.5-flash", active: false },
      ],
    });
    callLlm.mockResolvedValue({ text: '{"translated_text": "Hola"}', usage: { input_tokens: 100, output_tokens: 50, duration_ms: 1500 } });
    writeOutput.mockResolvedValue("out-id");

    const res = mockRes();
    await translate(
      { body: { extractionFileId: "file123", sourceFileName: "doc.pdf" } },
      res
    );

    expect(callLlm).toHaveBeenCalledTimes(2);
    const result = res.json.mock.calls[0][0];
    expect(result.translations).toHaveLength(2);
  });

  function twoModelSetup() {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadConfig.mockResolvedValue({
      models: [
        { role: "translate", provider: "anthropic", model: "claude-sonnet-4-6", active: true },
        { role: "translate", provider: "google", model: "gemini-3.1-pro-preview", active: true },
      ],
    });
  }

  test("all models fail in ways that won't fix themselves: recorded per model, notified once, not retried", async () => {
    twoModelSetup();
    callLlm
      .mockRejectedValueOnce(new Error("Request timed out."))
      .mockRejectedValueOnce(new Error("Gemini API key missing"));

    const res = mockRes();
    await translate(
      { body: { extractionFileId: "file123", sourceFileName: "test.pdf" } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(StatusCodes.OK);
    const result = res.json.mock.calls[0][0];
    expect(result).toEqual(expect.objectContaining({ status: "failed", retry: false }));
    expect(result.translations).toHaveLength(2);
    expect(result.translations[0]).toEqual(expect.objectContaining({
      status: "failed", retryable: false, error: expect.stringContaining("Request timed out"),
    }));
    // One Processing Log row per model, no extra summary row; one Chat notice
    expect(logTranslationResult).toHaveBeenCalledTimes(2);
    expect(notifyTranslationFailed).toHaveBeenCalledTimes(1);
  });

  test("all models fail temporarily (after in-request retries): 500 so Pub/Sub retries", async () => {
    twoModelSetup();
    callLlm
      .mockRejectedValueOnce(claudeStatusError(429))
      .mockRejectedValueOnce(claudeStatusError(529));

    const res = mockRes();
    await translate({ body: { extractionFileId: "file123", sourceFileName: "test.pdf" } }, res);

    expect(res.status).toHaveBeenCalledWith(StatusCodes.INTERNAL_SERVER_ERROR);
    expect(res.json.mock.calls[0][0]).toEqual(expect.objectContaining({ retry: true }));
    expect(notifyTranslationFailed).not.toHaveBeenCalled();
  });

  test("one temporary, one permanent failure: not retried (a retry would re-bill the permanent one)", async () => {
    twoModelSetup();
    callLlm
      .mockRejectedValueOnce(claudeStatusError(429))
      .mockRejectedValueOnce(new Error("LLM returned invalid JSON"));

    const res = mockRes();
    await translate({ body: { extractionFileId: "file123", sourceFileName: "test.pdf" } }, res);

    expect(res.status).toHaveBeenCalledWith(StatusCodes.OK);
    expect(res.json.mock.calls[0][0].retry).toBe(false);
  });

  test("saving fails after a successful translation: not retried, even if Drive's error looks temporary", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [{ id: "b01", text: "Hello", translate: true }] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadConfig.mockResolvedValue({
      models: [{ role: "translate", provider: "anthropic", model: "claude-sonnet-4-6", active: true }],
    });
    callLlm.mockResolvedValue({ text: HOLA_TRANSLATION, usage: { input_tokens: 1, output_tokens: 1, duration_ms: 1 } });
    writeOutput.mockRejectedValue(googleApiError(503, "Backend Error"));

    const res = mockRes();
    await translate({ body: { extractionFileId: "file123", sourceFileName: "test.pdf" } }, res);

    expect(res.status).toHaveBeenCalledWith(StatusCodes.OK);
    const result = res.json.mock.calls[0][0];
    expect(result.retry).toBe(false);
    expect(result.translations[0].error).toContain("failed after translating");
  });

  describe("pilot size limit backstop", () => {
    const { loadSettings } = require("../translate/loaders.js");
    const blocks = (n) => Array.from({ length: n }, (_, i) => ({ id: `b${i}`, text: "x", translate: true }));
    function setup(extraction) {
      loadExtractionJson.mockResolvedValue(extraction);
      loadDoc.mockResolvedValue("Base prompt");
      loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
      loadConfig.mockResolvedValue({
        models: [{ role: "translate", provider: "anthropic", model: "claude-sonnet-4-6", active: true }],
      });
    }

    test("over the block limit: stopped before any model call, with a plain-language reason", async () => {
      setup({ blocks: blocks(201) });
      const res = mockRes();
      await translate({ body: { extractionFileId: "file123", sourceFileName: "big.pdf", sourceFileId: "src" } }, res);
      expect(callLlm).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(StatusCodes.OK);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        retry: false, error: "Over the pilot size limits: 201 blocks (limit: 200)",
      }));
      expect(notifyTranslationFailed).toHaveBeenCalledWith(expect.objectContaining({ reasons: [REASONS.tooLarge] }));
    });

    test("the limit comes from the Settings tab", async () => {
      loadSettings.mockResolvedValueOnce({ green_max_blocks: 2, yellow_max_blocks: 3 });
      setup({ blocks: blocks(4) });
      await translate({ body: { extractionFileId: "file123", sourceFileName: "a.pdf" } }, mockRes());
      expect(callLlm).not.toHaveBeenCalled();
    });

    test("Extract's size result is carried into the translation JSON", async () => {
      const size = { category: "yellow", pages: 4, pagesEstimated: false, blocks: 1 };
      setup({ blocks: blocks(1), size });
      callLlm.mockResolvedValue({ text: JSON.stringify({ blocks: [{ id: "b0", translated_text: "Hola" }], metadata: {} }),
        usage: { input_tokens: 1, output_tokens: 1, duration_ms: 1 } });
      writeOutput.mockResolvedValue("out-id");
      await translate({ body: { extractionFileId: "file123", sourceFileName: "a.pdf" } }, mockRes());
      expect(writeOutput.mock.calls[0][1].size).toEqual(size);
    });
  });

  test("Chat notice shows plain-language reasons, not the technical error", async () => {
    const { notifyTranslationFailed: realNotify } = jest.requireActual("../translate/notifier.js");
    const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({ ok: true });
    const saved = process.env.GOOGLE_CHAT_WEBHOOK_URL;
    process.env.GOOGLE_CHAT_WEBHOOK_URL = "https://chat.example/webhook";
    const textFor = async (reasons) => {
      fetchSpy.mockClear();
      await realNotify({ sourceFileName: "f.pdf", reasons, submittedByEmail: "a@b.org" });
      return JSON.parse(fetchSpy.mock.calls[0][1].body).text;
    };
    try {
      expect(await textFor(["The model skipped part of the document."])).toBe(
        "User: a@b.org\n" +
        "⚠️ Translation failed for *f.pdf*. It won't be retried automatically.\n" +
        "*Reason:* The model skipped part of the document.\n" +
        "Contact your workflow owner. Full details are in the Processing Log.");
      expect(await textFor(["a/x: one.", "g/y: two."])).toContain("*Reasons:*\n• a/x: one.\n• g/y: two.\n");
    } finally {
      if (saved === undefined) delete process.env.GOOGLE_CHAT_WEBHOOK_URL;
      else process.env.GOOGLE_CHAT_WEBHOOK_URL = saved;
      fetchSpy.mockRestore();
    }
  });

  test("all models fail: Chat gets one reason per model when they differ, one line when they match", async () => {
    twoModelSetup();
    callLlm
      .mockRejectedValueOnce(claudeStatusError(404))
      .mockRejectedValueOnce(new Anthropic.APIConnectionTimeoutError());
    await translate({ body: { extractionFileId: "file123", sourceFileName: "test.pdf" } }, mockRes());
    expect(notifyTranslationFailed).toHaveBeenLastCalledWith(expect.objectContaining({ reasons: [
      `anthropic/claude-sonnet-4-6: ${REASONS.modelNotFound}`,
      `google/gemini-3.1-pro-preview: ${REASONS.timeout}`,
    ] }));

    twoModelSetup();
    callLlm.mockRejectedValue(claudeStatusError(404));
    await translate({ body: { extractionFileId: "file123", sourceFileName: "test.pdf" } }, mockRes());
    expect(notifyTranslationFailed).toHaveBeenLastCalledWith(expect.objectContaining({ reasons: [REASONS.modelNotFound] }));
  });

  test("an unshared input file: Chat says so in plain language", async () => {
    loadExtractionJson.mockRejectedValue(googleApiError(404, "File not found"));
    await translate({ body: { extractionFileId: "file123", sourceFileName: "test.pdf" } }, mockRes());
    expect(notifyTranslationFailed).toHaveBeenCalledWith(expect.objectContaining({ reasons: [REASONS.inputNotFound] }));
  });

  test("reports per-model errors without failing the whole request", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadConfig.mockResolvedValue({
      models: [
        { role: "translate", provider: "anthropic", model: "claude-sonnet-4-6", active: true },
        { role: "translate", provider: "google", model: "gemini-3.1-pro-preview", active: true },
      ],
    });
    callLlm
      .mockResolvedValueOnce({ text: '{"translated_text": "Hola"}', usage: { input_tokens: 100, output_tokens: 50, duration_ms: 1500 } })
      .mockRejectedValueOnce(new Error("Gemini API key missing"));
    writeOutput.mockResolvedValue("out-id");

    const res = mockRes();
    await translate(
      { body: { extractionFileId: "file123", sourceFileName: "test.pdf" } },
      res
    );

    const result = res.json.mock.calls[0][0];
    expect(result.status).toBe("partial");
    expect(result.translations[0].outputFileId).toBe("out-id");
    expect(result.translations[1].error).toContain("Gemini API key missing");
  });

  test("handles Pub/Sub envelope end-to-end", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadConfig.mockResolvedValue({
      models: [{ role: "translate", provider: "anthropic", model: "claude-sonnet-4-6", active: true }],
    });
    callLlm.mockResolvedValue({ text: '{"translated_text": "Hola"}', usage: { input_tokens: 100, output_tokens: 50, duration_ms: 1500 } });
    writeOutput.mockResolvedValue("out-id");

    const payload = {
      extractionFileId: "file123",
      sourceFileName: "test.pdf",
      sourceFileId: "src456",
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64");

    const res = mockRes();
    await translate({ body: { message: { data: encoded } } }, res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "ok",
        extractionFileId: "file123",
      })
    );
  });
});

// --- formatGlossaryEntry ---

describe("translate structured logs", () => {
  function mockRes() {
    return { status: jest.fn().mockReturnThis(), json: jest.fn() };
  }

  function structuredLogs(spy) {
    return spy.mock.calls
      .map((c) => { try { return JSON.parse(c[0]); } catch { return null; } })
      .filter((e) => e && e.pipeline_stage === "translate");
  }

  beforeEach(() => {
    loadExtractionJson.mockResolvedValue({ blocks: [{ id: "b01", text: "Hello", translate: true }] });
    loadDoc.mockResolvedValue("Translate.");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadConfig.mockResolvedValue({
      models: [{ role: "translate", provider: "anthropic", model: "claude-sonnet-4-6", active: true }],
    });
    callLlm.mockResolvedValue({ text: HOLA_TRANSLATION, usage: { input_tokens: 1, output_tokens: 1, duration_ms: 1 } });
    writeOutput.mockResolvedValue("output-file-id");
  });

  test("includes the submitter's email when provided", async () => {
    const spy = jest.spyOn(console, "log").mockImplementation();
    await translate(
      { body: { extractionFileId: "f", sourceFileName: "a.pdf", sourceFileId: "s", submittedByEmail: "person@example.gov" } },
      mockRes()
    );
    const [entry] = structuredLogs(spy);
    spy.mockRestore();

    expect(entry.submittedByEmail).toBe("person@example.gov");
  });

  test("omits the field when there's no submitter", async () => {
    const spy = jest.spyOn(console, "log").mockImplementation();
    await translate({ body: { extractionFileId: "f", sourceFileName: "a.pdf", sourceFileId: "s" } }, mockRes());
    const [entry] = structuredLogs(spy);
    spy.mockRestore();

    expect(entry).toBeDefined();
    expect(entry).not.toHaveProperty("submittedByEmail");
  });
});

describe("formatGlossaryEntry", () => {
  test("returns null for row with no english term", () => {
    expect(formatGlossaryEntry({})).toBeNull();
    expect(formatGlossaryEntry({ [GLOSSARY_COLUMNS.ENGLISH_TERM]: "" })).toBeNull();
  });

  test("formats entry with just the term", () => {
    const row = { [GLOSSARY_COLUMNS.ENGLISH_TERM]: "actual leave" };
    expect(formatGlossaryEntry(row)).toBe("actual leave");
  });

  test("includes acronym in parentheses after term", () => {
    const row = {
      [GLOSSARY_COLUMNS.ENGLISH_TERM]: "Family and Medical Leave Insurance",
      [GLOSSARY_COLUMNS.ACRONYM]: "FAMLI",
    };
    expect(formatGlossaryEntry(row)).toContain("Family and Medical Leave Insurance (FAMLI)");
  });

  test("includes approved spanish translation", () => {
    const row = {
      [GLOSSARY_COLUMNS.ENGLISH_TERM]: "actual leave",
      [GLOSSARY_COLUMNS.APPROVED_SPANISH]: "duración real de la ausencia",
    };
    const result = formatGlossaryEntry(row);
    expect(result).toContain("Approved Spanish: duración real de la ausencia");
  });

  test("includes forbidden terms", () => {
    const row = {
      [GLOSSARY_COLUMNS.ENGLISH_TERM]: "actual leave",
      [GLOSSARY_COLUMNS.FORBIDDEN_TERMS]: "permiso, baja",
    };
    const result = formatGlossaryEntry(row);
    expect(result).toContain("Forbidden: permiso, baja");
  });

  test("includes definition", () => {
    const row = {
      [GLOSSARY_COLUMNS.ENGLISH_TERM]: "actual leave",
      [GLOSSARY_COLUMNS.DEFINITION]: "The total amount of continuous time away from work",
    };
    const result = formatGlossaryEntry(row);
    expect(result).toContain("Definition: The total amount of continuous time away from work");
  });

  test("includes example pair when both english and spanish present", () => {
    const row = {
      [GLOSSARY_COLUMNS.ENGLISH_TERM]: "actual leave",
      [GLOSSARY_COLUMNS.EXAMPLE_ENGLISH]: "Your actual leave duration",
      [GLOSSARY_COLUMNS.EXAMPLE_SPANISH]: "La duración real de su ausencia",
    };
    const result = formatGlossaryEntry(row);
    expect(result).toContain('Example: "Your actual leave duration" → "La duración real de su ausencia"');
  });

  test("omits example when only one language present", () => {
    const row = {
      [GLOSSARY_COLUMNS.ENGLISH_TERM]: "actual leave",
      [GLOSSARY_COLUMNS.EXAMPLE_ENGLISH]: "Your actual leave duration",
    };
    const result = formatGlossaryEntry(row);
    expect(result).not.toContain("Example:");
  });

  test("includes notes", () => {
    const row = {
      [GLOSSARY_COLUMNS.ENGLISH_TERM]: "Authorized Officer",
      [GLOSSARY_COLUMNS.NOTES]: 'Translate "leave" in this context as "ausencia"',
    };
    const result = formatGlossaryEntry(row);
    expect(result).toContain("Notes:");
  });

  test("formats a full entry with all fields", () => {
    const row = {
      [GLOSSARY_COLUMNS.ENGLISH_TERM]: "Authorized Officer",
      [GLOSSARY_COLUMNS.ACRONYM]: "AO",
      [GLOSSARY_COLUMNS.APPROVED_SPANISH]: "oficial autorizado",
      [GLOSSARY_COLUMNS.FORBIDDEN_TERMS]: "Do not capitalize in Spanish",
      [GLOSSARY_COLUMNS.DEFINITION]: "A representative of the employer",
      [GLOSSARY_COLUMNS.EXAMPLE_ENGLISH]: "Contact your Authorized Officer",
      [GLOSSARY_COLUMNS.EXAMPLE_SPANISH]: "Comuníquese con su oficial autorizado",
      [GLOSSARY_COLUMNS.NOTES]: "Always write the English term after",
    };
    const result = formatGlossaryEntry(row);
    expect(result).toContain("Authorized Officer (AO)");
    expect(result).toContain("Approved Spanish:");
    expect(result).toContain("Forbidden:");
    expect(result).toContain("Definition:");
    expect(result).toContain("Example:");
    expect(result).toContain("Notes:");
  });
});

// --- formatGlossary ---

describe("formatGlossary", () => {
  test("returns empty string for null", () => {
    expect(formatGlossary(null)).toBe("");
  });

  test("returns empty string for undefined", () => {
    expect(formatGlossary(undefined)).toBe("");
  });

  test("returns empty string for empty array", () => {
    expect(formatGlossary([])).toBe("");
  });

  test("filters out rows with no english term", () => {
    const rows = [
      { [GLOSSARY_COLUMNS.ENGLISH_TERM]: "" },
      { [GLOSSARY_COLUMNS.APPROVED_SPANISH]: "something" },
    ];
    expect(formatGlossary(rows)).toBe("");
  });

  test("joins multiple entries with double newlines", () => {
    const rows = [
      { [GLOSSARY_COLUMNS.ENGLISH_TERM]: "actual leave" },
      { [GLOSSARY_COLUMNS.ENGLISH_TERM]: "appeal" },
    ];
    const result = formatGlossary(rows);
    expect(result).toBe("actual leave\n\nappeal");
  });
});

// --- formatStatutes ---

describe("formatStatutes", () => {
  test("returns empty string for null", () => {
    expect(formatStatutes(null)).toBe("");
  });

  test("returns empty string for empty array", () => {
    expect(formatStatutes([])).toBe("");
  });

  test("wraps each statute in section-tagged XML", () => {
    const statutes = [
      { section: "Subtitle 1 — Definitions; General Provisions", body: "§ 8.3-101. Definitions.", filename: "subtitle-01-definitions.md" },
      { section: "Subtitle 7 — Benefits", body: "§ 8.3-701. Eligibility for benefits.", filename: "subtitle-07-benefits.md" },
    ];
    const result = formatStatutes(statutes);
    expect(result).toContain('<statute section="Subtitle 1 — Definitions; General Provisions">');
    expect(result).toContain("§ 8.3-101. Definitions.");
    expect(result).toContain('<statute section="Subtitle 7 — Benefits">');
    expect(result).toContain("</statute>");
  });
});

// --- buildTranslationPrompt ---

describe("buildTranslationPrompt", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("assembles prompt with extraction JSON and no glossary", async () => {
    const extractionJson = {
      page_metadata: [{ page_number: 1, dimensions_description: "8.5x11in portrait", layout_type: "single-column", layout_description: "Single column layout" }],
      blocks: [{ id: "b01", text: "Hello", translate: true }],
      non_translatable_elements: [],
      translation_warnings: [],
    };
    loadExtractionJson.mockResolvedValue(extractionJson);
    loadDoc.mockResolvedValue(
      "Translate this."
    );
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);

    const { prompt, promptMetrics } = await buildTranslationPrompt("file123");

    expect(loadExtractionJson).toHaveBeenCalledWith("file123");
    expect(prompt).toContain("Translate this.");
    expect(prompt).toContain("<extraction_context>");
    expect(prompt).toContain("<extraction>");
    expect(prompt).toContain('"id": "b01"');
    expect(prompt).not.toContain("<glossary>");
    expect(promptMetrics.prompt_template_tokens).toBeGreaterThan(0);
    expect(promptMetrics.extraction_tokens).toBeGreaterThan(0);
    expect(promptMetrics.glossary_tokens).toBe(0);
  });

  test("includes glossary when sheet has data", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(glossaryTable([
      {
        [GLOSSARY_COLUMNS.ENGLISH_TERM]: "actual leave",
        [GLOSSARY_COLUMNS.APPROVED_SPANISH]: "duración real de la ausencia",
      },
    ]));

    const { prompt, promptMetrics } = await buildTranslationPrompt("file123");

    expect(prompt).toContain("<glossary>");
    expect(prompt).toContain("actual leave");
    expect(prompt).toContain("duración real de la ausencia");
    expect(promptMetrics.glossary_tokens).toBeGreaterThan(0);
  });

  test("continues without glossary when sheet loading fails", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockRejectedValue(new Error("GLOSSARY_SHEET_ID not set in .env"));

    const logSpy = jest.spyOn(console, "log").mockImplementation();

    const { prompt } = await buildTranslationPrompt("file123");

    expect(prompt).toContain("<extraction>");
    expect(prompt).not.toContain("<glossary>");
    const [problem] = inputProblems(logSpy);
    expect(problem.severity).toBe("ERROR");
    expect(problem.message).toContain("could not load");
    // No pipeline_stage, or the pipeline_stage_status metric counts it as a run
    expect(problem).not.toHaveProperty("pipeline_stage");

    logSpy.mockRestore();
  });

  test("prompt sections appear in correct order", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(glossaryTable([
      { [GLOSSARY_COLUMNS.ENGLISH_TERM]: "term" },
    ]));
    loadStatutes.mockResolvedValue([
      { section: "Subtitle 7 — Benefits", body: "§ 8.3-701. Eligibility for benefits.", filename: "subtitle-07-benefits.md" },
    ]);

    const { prompt } = await buildTranslationPrompt("file123");

    const contextIdx = prompt.indexOf("<extraction_context>");
    const extractionIdx = prompt.indexOf("<extraction>");
    const glossaryIdx = prompt.indexOf("<glossary>");
    const statutesIdx = prompt.indexOf("<statutes>");

    expect(contextIdx).toBeLessThan(extractionIdx);
    expect(extractionIdx).toBeLessThan(glossaryIdx);
    expect(glossaryIdx).toBeLessThan(statutesIdx);
  });

  test("includes statutes when loadStatutes returns data", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadStatutes.mockResolvedValue([
      { section: "Subtitle 7 — Benefits", body: "§ 8.3-701. Eligibility for benefits.", filename: "subtitle-07-benefits.md" },
    ]);

    const { prompt, promptMetrics } = await buildTranslationPrompt("file123");

    expect(prompt).toContain("<statutes>");
    expect(prompt).toContain('<statute section="Subtitle 7 — Benefits">');
    expect(prompt).toContain("§ 8.3-701. Eligibility for benefits.");
    expect(promptMetrics.statutes_tokens).toBeGreaterThan(0);
  });

  test("asks for a document fit judgment after the statutes", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadStatutes.mockResolvedValue([
      { section: "Subtitle 7 — Benefits", body: "§ 8.3-701. Eligibility for benefits.", filename: "subtitle-07-benefits.md" },
    ]);

    const { prompt, promptForBlocks } = await buildTranslationPrompt("file123");

    expect(prompt).toContain(`<document_fit>\n${DOCUMENT_FIT_INSTRUCTION}\n</document_fit>`);
    expect(prompt.indexOf("<statutes>")).toBeLessThan(prompt.indexOf("<document_fit>"));
    // Every chunk's prompt asks too (chunk results are merged)
    expect(promptForBlocks([])).toContain("<document_fit>");
  });

  test("omits statutes when includeStatutes is false", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadStatutes.mockResolvedValue([
      { section: "Subtitle 7 — Benefits", body: "§ 8.3-701. Eligibility for benefits.", filename: "subtitle-07-benefits.md" },
    ]);

    const { prompt } = await buildTranslationPrompt("file123", { includeStatutes: false });

    expect(prompt).not.toContain("<statutes>");
    expect(loadStatutes).not.toHaveBeenCalled();
  });

  test("continues without statutes when loading fails", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadStatutes.mockRejectedValue(new Error("GCS bucket not found"));

    const logSpy = jest.spyOn(console, "log").mockImplementation();

    const { prompt } = await buildTranslationPrompt("file123");

    expect(prompt).toContain("<extraction>");
    expect(prompt).not.toContain("<statutes>");
    const problem = inputProblems(logSpy).find((p) => p.input_problem === "statutes");
    expect(problem.message).toContain("could not load statute files: GCS bucket not found");

    logSpy.mockRestore();
  });

  test("logs an input problem when no statute files are found", async () => {
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadStatutes.mockResolvedValue([]);

    const logSpy = jest.spyOn(console, "log").mockImplementation();

    const { prompt } = await buildTranslationPrompt("file123");

    expect(prompt).not.toContain("<statutes>");
    const problem = inputProblems(logSpy).find((p) => p.input_problem === "statutes");
    expect(problem.severity).toBe("ERROR");
    expect(problem.message).toContain("no statute files found");
    expect(problem).toHaveProperty("statutes_bucket");

    logSpy.mockRestore();
  });
});

// --- loadTranslationSchema ---

describe("loadTranslationSchema", () => {
  test("loads Claude schema with additionalProperties", () => {
    const schema = loadTranslationSchema(PROVIDER_ANTHROPIC);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.blocks).toBeDefined();
    expect(schema.properties.metadata).toBeDefined();
  });

  test("loads Gemini schema without additionalProperties", () => {
    const schema = loadTranslationSchema(PROVIDER_GOOGLE);
    expect(schema.additionalProperties).toBeUndefined();
    expect(schema.properties.blocks).toBeDefined();
    expect(schema.properties.metadata).toBeDefined();
  });

  test("throws for unknown provider", () => {
    expect(() => loadTranslationSchema("openai")).toThrow("No translation schema for provider");
  });

  test("both schemas have the same required fields", () => {
    const claude = loadTranslationSchema(PROVIDER_ANTHROPIC);
    const gemini = loadTranslationSchema(PROVIDER_GOOGLE);
    expect(claude.required).toEqual(gemini.required);
  });
});

// --- parseStatuteFile ---

const { parseStatuteFile, formatTimestamp } = jest.requireActual("../translate/loaders.js");

describe("parseStatuteFile", () => {
  test("extracts section title from markdown heading", () => {
    const content = "# Subtitle 7 — Benefits\n\n§ 8.3-701. Eligibility for benefits.";
    const result = parseStatuteFile("subtitle-07-benefits.md", content);
    expect(result.section).toBe("Subtitle 7 — Benefits");
    expect(result.body).toBe("§ 8.3-701. Eligibility for benefits.");
    expect(result.filename).toBe("subtitle-07-benefits.md");
  });

  test("uses first line as section when no markdown heading", () => {
    const content = "Subtitle 7 — Benefits\n\n§ 8.3-701. Eligibility for benefits.";
    const result = parseStatuteFile("subtitle-07-benefits.md", content);
    expect(result.section).toBe("Subtitle 7 — Benefits");
    expect(result.body).toBe("§ 8.3-701. Eligibility for benefits.");
  });

  test("handles empty content", () => {
    const result = parseStatuteFile("subtitle-07-benefits.md", "");
    expect(result.section).toBe("subtitle-07-benefits");
    expect(result.body).toBe("");
  });
});

// --- formatTimestamp ---

describe("formatTimestamp", () => {
  test("produces MM/DD/YYYY HH:MM with no comma", () => {
    const result = formatTimestamp(new Date(2026, 6, 8, 14, 5));
    expect(result).toBe("07/08/2026 14:05");
  });

  test("zero-pads single-digit month and day", () => {
    const result = formatTimestamp(new Date(2026, 0, 3, 9, 7));
    expect(result).toBe("01/03/2026 09:07");
  });

  test("handles midnight", () => {
    const result = formatTimestamp(new Date(2026, 11, 25, 0, 0));
    expect(result).toBe("12/25/2026 00:00");
  });
});

// --- logTranslationResult (actual loader, googleapis mocked) ---

const mockSheetsAppend = jest.fn();
const mockSheetsGet = jest.fn();
jest.mock("../translate/node_modules/googleapis", () => ({
  google: {
    auth: { GoogleAuth: jest.fn() },
    sheets: () => ({ spreadsheets: { values: { append: mockSheetsAppend, get: mockSheetsGet } } }),
  },
}));

const {
  logTranslationResult: actualLogTranslationResult,
  loadConfig: actualLoadConfig,
} = jest.requireActual("../translate/loaders.js");

describe("logTranslationResult", () => {
  // Processing log columns (A–K): fileId, fileName, processedAt, status,
  // durationMs, errorDetails, outputJsonId, provider, model, submittedBy, outputDocUrl, outputDocId
  const COL_DURATION = 4;
  const COL_ERROR = 5;
  const COL_OUTPUT_FILE_ID = 6;
  const COL_SUBMITTED_BY = 9;
  const COL_OUTPUT_DOC_URL = 10;
  const COL_OUTPUT_DOC_ID = 11;
  let savedSheetId;

  beforeEach(() => {
    savedSheetId = process.env.PROCESSING_LOG_SHEET_ID;
    process.env.PROCESSING_LOG_SHEET_ID = "log-sheet";
    mockSheetsAppend.mockReset().mockResolvedValue({});
    jest.spyOn(console, "log").mockImplementation();
  });

  afterEach(() => {
    if (savedSheetId === undefined) delete process.env.PROCESSING_LOG_SHEET_ID;
    else process.env.PROCESSING_LOG_SHEET_ID = savedSheetId;
    console.log.mockRestore();
  });

  function loggedRow() {
    return mockSheetsAppend.mock.calls[0][0].requestBody.values[0];
  }

  test("writes the error to Error Detail, not Duration", async () => {
    await actualLogTranslationResult("src-1", "a.pdf", {
      status: "failed", error: "LLM returned invalid JSON", provider: "google", model: "gemini",
    });

    const row = loggedRow();
    expect(row[COL_DURATION]).toBe("");
    expect(row[COL_ERROR]).toBe("LLM returned invalid JSON");
  });

  test("writes LLM duration and output file on success", async () => {
    await actualLogTranslationResult("src-1", "a.pdf", {
      status: "translated", outputFileId: "out-1", provider: "google", model: "gemini",
      usage: { duration_ms: 1234 }, submittedByEmail: "person@example.gov",
    });

    const row = loggedRow();
    expect(row).toHaveLength(12);
    expect(row[COL_OUTPUT_DOC_URL]).toBe("");
    expect(row[COL_OUTPUT_DOC_ID]).toBe("");
    expect(row[COL_DURATION]).toBe(1234);
    expect(row[COL_ERROR]).toBe("");
    expect(row[COL_OUTPUT_FILE_ID]).toBe("out-1");
    expect(row[COL_SUBMITTED_BY]).toBe("person@example.gov");
  });

  test("writes a doc-created row with the doc URL and ID and the doc build time", async () => {
    await actualLogTranslationResult("src-1", "a.pdf", {
      status: "doc-created", outputFileId: "json-1", outputDocUrl: "https://docs.google.com/document/d/doc-1",
      outputDocId: "doc-1",
      provider: "google", model: "gemini", durationMs: 4200,
    });

    const row = loggedRow();
    expect(row[3]).toBe("doc-created");
    expect(row[COL_DURATION]).toBe(4200);
    expect(row[COL_OUTPUT_FILE_ID]).toBe("json-1");
    expect(row[COL_OUTPUT_DOC_URL]).toBe("https://docs.google.com/document/d/doc-1");
    expect(row[COL_OUTPUT_DOC_ID]).toBe("doc-1");
    expect(mockSheetsAppend.mock.calls[0][0].range).toBe("ProcessingLog!A:L");
  });
});

// --- Glossary checks (header row, counts, input problems) ---

describe("buildGlossary", () => {
  const T = GLOSSARY_COLUMNS;

  test("counts included entries, forbidden terms, and skipped rows", () => {
    const glossary = buildGlossary(glossaryTable([
      { [T.ENGLISH_TERM]: "leave", [T.APPROVED_SPANISH]: "licencia", [T.FORBIDDEN_TERMS]: "permiso" },
      { [T.ENGLISH_TERM]: "claim", [T.APPROVED_SPANISH]: "solicitud" },
      { [T.ENGLISH_TERM]: "", [T.NOTES]: "orphan note" },
      { [T.ENGLISH_TERM]: "", [T.NOTES]: "" },
    ]));

    expect(glossary.included).toBe(2);
    expect(glossary.withForbidden).toBe(1);
    expect(glossary.skippedRows).toBe(1); // the fully blank row isn't counted
    expect(glossary.missingColumns).toEqual([]);
    expect(glossary.text).toContain("Forbidden: permiso");
  });

  test("reports missing columns when row 1 isn't the header row", () => {
    // e.g. a "Last updated" row above the headers: row 1 becomes the header row
    const glossary = buildGlossary({
      headers: ["Last updated: Oct 1"],
      rows: [{ "last updated: oct 1": "English Term" }],
    });

    expect(glossary.included).toBe(0);
    expect(glossary.missingColumns).toContain(T.ENGLISH_TERM);
  });

  test("reports a renamed column, ignoring case", () => {
    const headers = GLOSSARY_HEADERS
      .map((h) => (h === T.FORBIDDEN_TERMS ? "Forbidden Terms (Do Not Use)" : h.toUpperCase()));
    const glossary = buildGlossary({ headers, rows: [] });

    expect(glossary.missingColumns).toEqual([T.FORBIDDEN_TERMS]);
  });

  test("doesn't require the Status column (it isn't read)", () => {
    const headers = GLOSSARY_HEADERS.filter((h) => h !== T.STATUS);
    expect(buildGlossary({ headers, rows: [] }).missingColumns).toEqual([]);
  });
});

describe("buildTranslationPrompt glossary logging", () => {
  const T = GLOSSARY_COLUMNS;
  let logSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    loadExtractionJson.mockResolvedValue({ blocks: [] });
    loadDoc.mockResolvedValue("Base prompt");
    loadStatutes.mockResolvedValue([{ section: "S", body: "Statute text", filename: "s.md" }]);
    logSpy = jest.spyOn(console, "log").mockImplementation();
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  test("valid glossary: logs included counts, no input problems", async () => {
    loadSheetTable.mockResolvedValue(glossaryTable([
      { [T.ENGLISH_TERM]: "leave", [T.FORBIDDEN_TERMS]: "permiso" },
      { [T.ENGLISH_TERM]: "claim" },
    ]));

    const { promptMetrics } = await buildTranslationPrompt("file123");

    expect(inputProblems(logSpy)).toEqual([]);
    expect(promptMetrics.glossary_entries).toBe(2);
    expect(promptMetrics.glossary_entries_with_forbidden).toBe(1);
    expect(logSpy.mock.calls.flat().join("\n")).toContain("Glossary: 2 entries included in the prompt");
  });

  test("header row not in row 1: logs missing columns and zero entries", async () => {
    loadSheetTable.mockResolvedValue({
      headers: ["Last updated: Oct 1"],
      rows: [{ "last updated: oct 1": "English Term" }, { "last updated: oct 1": "leave" }],
    });

    const { prompt, promptMetrics } = await buildTranslationPrompt("file123");

    const problems = inputProblems(logSpy);
    expect(problems.map((p) => p.input_problem)).toEqual(["glossary", "glossary"]);
    expect(problems[0].missing_columns).toContain(T.ENGLISH_TERM);
    expect(problems[0].found_headers).toEqual(["Last updated: Oct 1"]);
    expect(problems[0].message).toContain("Row 1 must be the header row");
    expect(problems[1].message).toContain("no glossary entries were included");
    expect(prompt).not.toContain("<glossary>");
    expect(promptMetrics.glossary_entries).toBe(0);
  });

  test("renamed Forbidden Terms column: logs it, still includes entries", async () => {
    const headers = GLOSSARY_HEADERS
      .map((h) => (h === T.FORBIDDEN_TERMS ? "Forbidden Terms (Do Not Use)" : h));
    loadSheetTable.mockResolvedValue({
      headers,
      rows: [{ [T.ENGLISH_TERM]: "leave", "forbidden terms (do not use)": "permiso" }],
    });

    const { prompt, promptMetrics } = await buildTranslationPrompt("file123");

    const [problem] = inputProblems(logSpy);
    expect(problem.missing_columns).toEqual([T.FORBIDDEN_TERMS]);
    expect(prompt).toContain("<glossary>");
    expect(prompt).not.toContain("permiso");
    expect(promptMetrics.glossary_entries).toBe(1);
    expect(promptMetrics.glossary_entries_with_forbidden).toBe(0);
  });

  test("empty glossary: logs that no entries were included", async () => {
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);

    await buildTranslationPrompt("file123");

    const [problem] = inputProblems(logSpy);
    expect(problem.message).toContain("no glossary entries were included in the prompt (0 rows read");
  });
});

// --- loadConfig (actual loader, googleapis mocked) ---

describe("loadConfig", () => {
  const CONFIG_HEADERS = ["Role", "Provider", "Model", "Active", "Effort"];
  let saved;
  let logSpy;

  beforeEach(() => {
    saved = { sheetId: process.env.MODEL_CONFIG_SHEET_ID, kService: process.env.K_SERVICE };
    mockSheetsGet.mockReset();
    logSpy = jest.spyOn(console, "log").mockImplementation();
  });

  afterEach(() => {
    for (const [key, value] of [["MODEL_CONFIG_SHEET_ID", saved.sheetId], ["K_SERVICE", saved.kService]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    logSpy.mockRestore();
  });

  test("uses the local fixture when the sheet ID is unset outside Cloud Run", async () => {
    process.env.MODEL_CONFIG_SHEET_ID = "";
    delete process.env.K_SERVICE;

    const config = await actualLoadConfig();

    expect(config.models.length).toBeGreaterThan(0);
    expect(inputProblems(logSpy)).toEqual([]);
  });

  test("errors instead of using the fixture when the sheet ID is unset on Cloud Run", async () => {
    process.env.MODEL_CONFIG_SHEET_ID = "";
    process.env.K_SERVICE = "translate";

    await expect(actualLoadConfig()).rejects.toThrow("MODEL_CONFIG_SHEET_ID is not set");
    const [problem] = inputProblems(logSpy);
    expect(problem.input_problem).toBe("model_config");
  });

  test("parses a valid sheet", async () => {
    process.env.MODEL_CONFIG_SHEET_ID = "config-sheet";
    mockSheetsGet.mockResolvedValue({ data: { values: [
      CONFIG_HEADERS,
      ["translate", "Anthropic", "claude-opus-5", "yes", "high"],
    ] } });

    const { models } = await actualLoadConfig();

    expect(models).toEqual([
      { role: "translate", provider: "anthropic", model: "claude-opus-5", active: true, effort: "high" },
    ]);
    expect(inputProblems(logSpy)).toEqual([]);
  });

  test("errors and names missing columns when row 1 isn't the header row", async () => {
    process.env.MODEL_CONFIG_SHEET_ID = "config-sheet";
    mockSheetsGet.mockResolvedValue({ data: { values: [
      ["Last updated: Oct 1"],
      CONFIG_HEADERS,
      ["translate", "anthropic", "claude-opus-5", "YES"],
    ] } });

    await expect(actualLoadConfig()).rejects.toThrow("missing expected columns: role, provider, model, active");
    const [problem] = inputProblems(logSpy);
    expect(problem.found_headers).toEqual(["Last updated: Oct 1"]);
  });

  test("errors on a renamed column", async () => {
    process.env.MODEL_CONFIG_SHEET_ID = "config-sheet";
    mockSheetsGet.mockResolvedValue({ data: { values: [
      ["Role", "Provider", "Model", "Active?"],
      ["translate", "anthropic", "claude-opus-5", "YES"],
    ] } });

    await expect(actualLoadConfig()).rejects.toThrow("missing expected columns: active");
  });

  test("errors when there are no data rows", async () => {
    process.env.MODEL_CONFIG_SHEET_ID = "config-sheet";
    mockSheetsGet.mockResolvedValue({ data: { values: [CONFIG_HEADERS] } });

    await expect(actualLoadConfig()).rejects.toThrow("no data rows");
  });
});

// --- Doc step rows (translate handler) ---

describe("translate doc step logging", () => {
  function mockRes() {
    return { status: jest.fn().mockReturnThis(), json: jest.fn() };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    loadExtractionJson.mockResolvedValue({ blocks: [{ id: "b01", text: "Hello", translate: true }] });
    loadDoc.mockResolvedValue("Translate.");
    loadSheetTable.mockResolvedValue(EMPTY_GLOSSARY);
    loadStatutes.mockResolvedValue([]);
    loadConfig.mockResolvedValue({
      models: [{ role: "translate", provider: "anthropic", model: "claude-sonnet-4-6", active: true }],
    });
    callLlm.mockResolvedValue({ text: HOLA_TRANSLATION, usage: { input_tokens: 1, output_tokens: 1, duration_ms: 1 } });
    writeOutput.mockResolvedValue("translation-json-id");
    jest.spyOn(console, "log").mockImplementation();
    jest.spyOn(console, "error").mockImplementation();
    jest.spyOn(console, "warn").mockImplementation();
  });

  afterEach(() => jest.restoreAllMocks());

  test("writes translated, then doc-created with the doc URL", async () => {
    createTranslationDoc.mockResolvedValue("output-doc-id");

    await translate({ body: { extractionFileId: "f", sourceFileName: "a.pdf", sourceFileId: "src" } }, mockRes());

    const rows = logTranslationResult.mock.calls.map((c) => c[2]);
    expect(rows.map((r) => r.status)).toEqual(["translated", "doc-created"]);
    expect(rows[1]).toMatchObject({
      outputFileId: "translation-json-id",
      outputDocUrl: "https://docs.google.com/document/d/output-doc-id",
      outputDocId: "output-doc-id",
    });
    expect(rows[1].durationMs).toEqual(expect.any(Number));
  });

  test("writes doc-failed with the error when the doc build fails", async () => {
    createTranslationDoc.mockRejectedValue(new Error("Docs API rate limit"));

    await translate({ body: { extractionFileId: "f", sourceFileName: "a.pdf", sourceFileId: "src" } }, mockRes());

    const rows = logTranslationResult.mock.calls.map((c) => c[2]);
    expect(rows.map((r) => r.status)).toEqual(["translated", "doc-failed"]);
    expect(rows[1]).toMatchObject({ outputFileId: "translation-json-id", error: "Docs API rate limit" });
    expect(rows[1].outputDocUrl).toBe("");
    expect(rows[1].outputDocId).toBe("");
  });

  test("passes the submitter's name and email to the Chat notification", async () => {
    createTranslationDoc.mockResolvedValue("output-doc-id");

    await translate({ body: {
      extractionFileId: "f", sourceFileName: "a.pdf", sourceFileId: "src",
      submittedByEmail: "pat@example.gov", submittedByName: "Pat Lee",
    } }, mockRes());

    expect(notifyDocCreated).toHaveBeenCalledWith(expect.objectContaining({
      docId: "output-doc-id", submittedByEmail: "pat@example.gov", submittedByName: "Pat Lee",
    }));
  });

  test("logs the doc step under its own pipeline stage", async () => {
    createTranslationDoc.mockResolvedValue("output-doc-id");

    await translate({ body: { extractionFileId: "f", sourceFileName: "a.pdf", sourceFileId: "src" } }, mockRes());

    const entries = console.log.mock.calls
      .map((c) => { try { return JSON.parse(c[0]); } catch { return null; } })
      .filter(Boolean);
    const doc = entries.find((e) => e.pipeline_stage === "translate_doc");
    expect(doc).toMatchObject({ status: "doc-created", docId: "output-doc-id", translationFileId: "translation-json-id" });
  });
});

describe("translation schemas: document_fit", () => {
  test.each([["claude", claudeSchema], ["gemini", geminiSchema]])("%s schema requires metadata.document_fit {matches, note}", (_, schema) => {
    const metadata = schema.properties.metadata;
    expect(metadata.required).toContain("document_fit");
    const fit = metadata.properties.document_fit;
    expect(fit.properties.matches.type).toBe("boolean");
    expect(fit.properties.note.type).toBe("string");
    expect(fit.required).toEqual(["matches", "note"]);
  });

  test("claude schema stays strict (no extra properties)", () => {
    expect(claudeSchema.properties.metadata.properties.document_fit.additionalProperties).toBe(false);
  });
});
