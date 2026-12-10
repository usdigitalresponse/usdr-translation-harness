const { runChecks } = require("../health-check/run-checks");
const { formatReport } = require("../health-check/report");
const { WHAT_TO_DO } = require("../health-check/runbook");
const { cellTime } = require("../health-check/checks/sheets");
const rules = require("../health-check/rules");

const PROJECT = "proj";
const REGION = "us-central1";
const NOW = Date.UTC(2026, 9, 28, 12, 0, 0);
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SHEETS_EPOCH_MS = Date.UTC(1899, 11, 30);
const toSerial = (ms) => (ms - SHEETS_EPOCH_MS) / MS_PER_DAY;

const IDS = {
  extractPrompt: "doc-extract",
  translatePrompt: "doc-translate",
  plPrompt: "doc-pl",
  rubric: "doc-rubric",
  glossary: "sheet-glossary",
  modelConfig: "sheet-config",
  processingLog: "sheet-log",
  refinementLog: "sheet-refine",
};

// ── Fakes ────────────────────────────────────────────────────────────────

function baseEnv() {
  return {
    extract: {
      EXTRACTION_PROMPT_DOC_ID: IDS.extractPrompt, DRIVE_EXTRACTION_JSON_FOLDER_ID: "f1",
      MODEL_CONFIG_SHEET_ID: IDS.modelConfig, PROCESSING_LOG_SHEET_ID: IDS.processingLog,
      PUBSUB_TOPIC_EXTRACTION_COMPLETE: "projects/proj/topics/extraction-complete",
      GOOGLE_CHAT_WEBHOOK_URL: { secret: true },
    },
    translate: {
      TRANSLATION_PROMPT_DOC_ID: IDS.translatePrompt, GLOSSARY_SHEET_ID: IDS.glossary,
      DRIVE_TRANSLATION_JSON_FOLDER_ID: "f2", DRIVE_TRANSLATION_DOC_STAGING_FOLDER_ID: "f3",
      DRIVE_TRANSLATION_DOC_FOLDER_ID: "f4", MODEL_CONFIG_SHEET_ID: IDS.modelConfig,
      PROCESSING_LOG_SHEET_ID: IDS.processingLog, STATUTES_GCS_BUCKET: "bucket",
      GOOGLE_CHAT_WEBHOOK_URL: { secret: true },
    },
    "plain-language-eval": {
      PLAIN_LANGUAGE_EVAL_PROMPT_DOC_ID: IDS.plPrompt, MODEL_CONFIG_SHEET_ID: IDS.modelConfig,
      PROCESSING_LOG_SHEET_ID: IDS.processingLog, DRIVE_PLAIN_LANGUAGE_EVAL_FOLDER_ID: "f5",
    },
    "eval-quality": {
      EVALUATION_RUBRIC_DOC_ID: IDS.rubric, MODEL_CONFIG_SHEET_ID: IDS.modelConfig,
      DRIVE_EVAL_RESULTS_FOLDER_ID: "f6", EVAL_QUALITY_RESULTS_SHEET_ID: "sheet-evals",
    },
    "capture-feedback": { DERIVED_GLOSSARY_SHEET_ID: IDS.refinementLog, DRIVE_FEEDBACK_FOLDER_ID: "f7" },
  };
}

function serviceResource(env, overrides = {}) {
  return {
    latestCreatedRevision: "projects/proj/locations/r/services/s/revisions/rev-2",
    latestReadyRevision: "projects/proj/locations/r/services/s/revisions/rev-2",
    trafficStatuses: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST", percent: 100 }],
    template: {
      containers: [{
        env: Object.entries(env).map(([name, value]) =>
          value && value.secret
            ? { name, valueSource: { secretKeyRef: { secret: name, version: "latest" } } }
            : { name, value }),
      }],
    },
    ...overrides,
  };
}

const textDoc = (title, text) => ({
  title, body: { content: [{ paragraph: { elements: [{ textRun: { content: text } }] } }] },
});
const tableOnlyDoc = (title, text) => ({
  title,
  body: { content: [{ table: { tableRows: [{ tableCells: [{ content: textDoc("", text).body.content }] }] } }] },
});

function baseSheets() {
  const glossaryHeader = ["English Term", "Acronym or Abbreviation", "Approved Spanish", "Forbidden Terms",
    "Definition/Context", "Example English", "Example Spanish", "Notes", "Status"];
  return {
    [`${IDS.glossary}|'FAMLI Spanish Glossary'!A:I`]: [glossaryHeader, ["leave", "", "licencia", "permiso"]],
    [`${IDS.modelConfig}|Config`]: [
      ["role", "provider", "model", "active"],
      ["extract", "anthropic", "claude-x", "YES"],
      ["translate", "anthropic", "claude-x", "yes"],
      ["plain-language-eval", "google", "gemini-x", "YES"],
      ["eval", "anthropic", "claude-x", "YES"],
    ],
    [`${IDS.modelConfig}|'Settings'!A:C`]: [
      ["setting", "value", "notes"],
      ...Object.entries(rules.SETTING_DEFAULTS).map(([k, v]) => [k, String(v), ""]),
    ],
    [`${IDS.processingLog}|'ProcessingLog'!A:L`]: [
      rules.PROCESSING_LOG_HEADERS,
      ["id1", "flyer.pdf", toSerial(NOW - 3600 * 1000), "triggered", 100, "", "", "", "", "a@md.gov"],
    ],
    ...Object.fromEntries(rules.REFINEMENT_LOG_TABS.map((tab) =>
      [`${IDS.refinementLog}|'${tab}'!1:1`, [rules.REFINEMENT_LOG_HEADERS]])),
    ["sheet-evals|'EvalQuality'!1:1"]: [rules.EVAL_RESULTS_HEADERS],
  };
}

const FOLDER = "application/vnd.google-apps.folder";
function baseFolders() {
  return Object.fromEntries(["f1", "f2", "f3", "f4", "f5", "f6", "f7"].map((id) =>
    [id, { id, name: `Folder ${id}`, mimeType: FOLDER, trashed: false, capabilities: { canAddChildren: true } }]));
}

const TOPIC = "projects/proj/topics/extraction-complete";
const SUBSCRIPTION = "projects/proj/subscriptions/eventarc-us-central1-extraction-to-translate-sub-123";
const DEAD_LETTER_TOPIC = "projects/proj/topics/translate-deadletter";
const HOLD_SUBSCRIPTION = "projects/proj/subscriptions/translate-deadletter-hold";
function basePubSub() {
  return {
    topics: { [TOPIC]: [SUBSCRIPTION], [DEAD_LETTER_TOPIC]: [HOLD_SUBSCRIPTION] },
    subscriptions: {
      [SUBSCRIPTION]: {
        ackDeadlineSeconds: 600,
        retryPolicy: { minimumBackoff: "10s", maximumBackoff: "600s" },
        deadLetterPolicy: { deadLetterTopic: DEAD_LETTER_TOPIC, maxDeliveryAttempts: 5 },
      },
      [HOLD_SUBSCRIPTION]: { ackDeadlineSeconds: 10 },
    },
    // Messages waiting on each subscription (pulled by the dead-letter check)
    messages: { [HOLD_SUBSCRIPTION]: [] },
    pullErrors: {},
  };
}

/** A dead-lettered Extract message for this file, as Pub/Sub returns it from pull. */
function deadLettered(fileName, i = 0) {
  return { ackId: `ack-${i}`, message: { data: Buffer.from(JSON.stringify({ sourceFileName: fileName })).toString("base64") } };
}

const badRange = (range) => Object.assign(new Error(`Unable to parse range: ${range}`), { code: 400 });

function fakeClients({
  env = baseEnv(), services = {}, docs, sheets = baseSheets(), runError = {},
  folders = baseFolders(), statuteFiles = ["statutes/md-labor-emply-t8.3/8.3-101.txt"],
  pubsub = basePubSub(), logEntries = [], inputFiles = { [INPUT_FOLDER]: [] },
} = {}) {
  const docMap = docs || {
    [IDS.extractPrompt]: textDoc("Extract prompt", "Extract the text."),
    [IDS.translatePrompt]: textDoc("Translate prompt", "Translate it."),
    [IDS.plPrompt]: textDoc("PL prompt", "Evaluate it."),
    [IDS.rubric]: tableOnlyDoc("Rubric", "Score 1-5."),
  };
  return {
    run: {
      projects: { locations: { services: { get: jest.fn(async ({ name }) => {
        const svc = name.split("/").pop();
        if (runError[svc]) throw runError[svc];
        if (!env[svc]) throw Object.assign(new Error("not found"), { code: 404 });
        return { data: serviceResource(env[svc], services[svc]) };
      }) } } },
    },
    docs: { documents: { get: jest.fn(async ({ documentId }) => {
      if (!docMap[documentId]) throw new Error("Requested entity was not found.");
      return { data: docMap[documentId] };
    }) } },
    sheets: { spreadsheets: { values: { get: jest.fn(async ({ spreadsheetId, range }) => {
      const key = `${spreadsheetId}|${range}`;
      if (!(key in sheets)) throw badRange(range);
      return { data: { values: sheets[key] } };
    }) } } },
    drive: { files: {
      get: jest.fn(async ({ fileId }) => {
        if (!folders[fileId]) throw new Error("File not found");
        return { data: folders[fileId] };
      }),
      // Input-folder listing for the backlog: q is "'<folderId>' in parents and ..."
      list: jest.fn(async ({ q }) => {
        const folderId = q.match(/^'([^']+)' in parents/)[1];
        if (!inputFiles[folderId]) throw new Error("File not found");
        return { data: { files: inputFiles[folderId] } };
      }),
    } },
    storage: { objects: { list: jest.fn(async ({ prefix }) => ({
      data: { items: statuteFiles.filter((n) => n.startsWith(prefix)).map((name) => ({ name })) },
    })) } },
    pubsub: { projects: {
      topics: {
        get: jest.fn(async ({ topic }) => {
          if (!pubsub.topics[topic]) throw new Error("Resource not found");
          return { data: { name: topic } };
        }),
        subscriptions: { list: jest.fn(async ({ topic }) => ({ data: { subscriptions: pubsub.topics[topic] } })) },
      },
      subscriptions: {
        get: jest.fn(async ({ subscription }) => ({ data: pubsub.subscriptions[subscription] })),
        pull: jest.fn(async ({ subscription, requestBody }) => {
          if ((pubsub.pullErrors || {})[subscription]) throw pubsub.pullErrors[subscription];
          return { data: { receivedMessages: ((pubsub.messages || {})[subscription] || []).slice(0, requestBody.maxMessages) } };
        }),
        modifyAckDeadline: jest.fn(async () => ({ data: {} })),
      },
    } },
    logging: { entries: { list: jest.fn(async ({ requestBody }) => ({
      data: { entries: logEntries.filter((e) => e.matches(requestBody.filter)) },
    })) } },
  };
}

const quiet = () => {};
const INPUT_FOLDER = "in-folder";
const INPUT_FOLDERS = [{ name: "INPUT_FOLDER_ID", id: INPUT_FOLDER }];

async function run({ inputFolders = INPUT_FOLDERS, ...opts } = {}) {
  return runChecks({ project: PROJECT, region: REGION, clients: fakeClients(opts), log: quiet, inputFolders });
}

const codes = (outcome) => outcome.problems.map((p) => p.code);

// Fix "now" so the Processing Log 24-hour window is deterministic
beforeEach(() => jest.spyOn(Date, "now").mockReturnValue(NOW));
afterEach(() => jest.restoreAllMocks());

// ── Tests ────────────────────────────────────────────────────────────────

describe("health check: everything configured", () => {
  test("no problems, and an all-clear message", async () => {
    const outcome = await run();
    expect(outcome.problems).toEqual([]);
    expect(formatReport(outcome, "USDR")).toMatch(/all clear/);
  });

  test("every problem code a check can produce has runbook text", () => {
    const source = require("fs").readdirSync(require("path").join(__dirname, "../health-check/checks"))
      .map((f) => require("fs").readFileSync(require("path").join(__dirname, "../health-check/checks", f), "utf-8"))
      .join("\n");
    const used = [...source.matchAll(/problem\([^)]*?"([a-z_]+)"/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const code of used) expect(WHAT_TO_DO).toHaveProperty(code);
  });
});

describe("Services check", () => {
  test("missing required env var", async () => {
    const env = baseEnv();
    delete env.translate.GOOGLE_CHAT_WEBHOOK_URL;
    const outcome = await run({ env });
    expect(codes(outcome)).toEqual(["env_var_missing"]);
    expect(outcome.problems[0].detail).toContain("GOOGLE_CHAT_WEBHOOK_URL");
  });

  test("service not deployed", async () => {
    const env = baseEnv();
    delete env["capture-feedback"];
    const outcome = await run({ env });
    expect(codes(outcome)).toContain("service_missing");
  });

  test("can't read settings (no Cloud Run Viewer role)", async () => {
    const outcome = await run({ runError: { extract: Object.assign(new Error("denied"), { code: 403 }) } });
    expect(codes(outcome)).toContain("settings_unreadable");
  });

  test("latest deploy never became ready, and traffic pinned to an old revision", async () => {
    const outcome = await run({ services: { translate: {
      latestCreatedRevision: "x/revisions/rev-3",
      trafficStatuses: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "rev-1", percent: 100 }],
    } } });
    expect(codes(outcome)).toEqual(["service_not_ready", "traffic_not_latest"]);
  });

  test("traffic pinned to the latest revision by name counts as serving latest", async () => {
    const outcome = await run({ services: { translate: {
      trafficStatuses: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "rev-2", percent: 100 }],
    } } });
    expect(outcome.problems).toEqual([]);
  });

  test("services pointing at different Model Config sheets", async () => {
    const env = baseEnv();
    env.extract.MODEL_CONFIG_SHEET_ID = "sheet-other";
    const sheets = { ...baseSheets(), "sheet-other|Config": baseSheets()[`${IDS.modelConfig}|Config`],
      "sheet-other|'Settings'!A:C": baseSheets()[`${IDS.modelConfig}|'Settings'!A:C`] };
    const outcome = await run({ env, sheets });
    expect(codes(outcome)).toEqual(["setting_mismatch"]);
  });
});

describe("Prompt and rubric docs check", () => {
  test("doc the service account can't open", async () => {
    const outcome = await run({ docs: {
      [IDS.translatePrompt]: textDoc("T", "x"), [IDS.plPrompt]: textDoc("P", "x"),
      [IDS.rubric]: textDoc("R", "x"),
    } });
    expect(codes(outcome)).toEqual(["doc_unreadable"]);
    expect(outcome.problems[0].resource).toContain("EXTRACTION_PROMPT_DOC_ID");
  });

  test("prompt whose text is only inside a table counts as empty; a rubric's doesn't", async () => {
    const outcome = await run({ docs: {
      [IDS.extractPrompt]: textDoc("E", "x"), [IDS.translatePrompt]: tableOnlyDoc("T", "x"),
      [IDS.plPrompt]: textDoc("P", "x"), [IDS.rubric]: tableOnlyDoc("R", "x"),
    } });
    expect(codes(outcome)).toEqual(["doc_empty"]);
    expect(outcome.problems[0].resource).toContain("'T'");
  });

  test("a new prompt env var (e.g. a second content type) is checked without code changes", async () => {
    const env = baseEnv();
    env.translate.TRANSLATION_PROMPT_DOC_ID_CONTENT_TYPE_TWO = "doc-type-two";
    const outcome = await run({ env });
    expect(codes(outcome)).toEqual(["doc_unreadable"]);
    expect(outcome.problems[0].resource).toContain("TRANSLATION_PROMPT_DOC_ID_CONTENT_TYPE_TWO");
  });
});

describe("Glossary check", () => {
  test("missing column", async () => {
    const sheets = baseSheets();
    sheets[`${IDS.glossary}|'FAMLI Spanish Glossary'!A:I`] = [["English Term", "Approved Spanish"], ["a", "b"]];
    const outcome = await run({ sheets });
    expect(codes(outcome)).toEqual(["glossary_missing_columns"]);
    expect(outcome.problems[0].detail).toContain("forbidden terms");
  });

  test("no entries", async () => {
    const sheets = baseSheets();
    const key = `${IDS.glossary}|'FAMLI Spanish Glossary'!A:I`;
    sheets[key] = [sheets[key][0]];
    expect(codes(await run({ sheets }))).toEqual(["glossary_empty"]);
  });

  test("uses GLOSSARY_SHEET_TAB when set", async () => {
    const env = baseEnv();
    env.translate.GLOSSARY_SHEET_TAB = "Medicaid Glossary";
    const outcome = await run({ env });
    expect(codes(outcome)).toEqual(["glossary_unreadable"]);
    expect(outcome.problems[0].resource).toContain("Medicaid Glossary");
  });
});

describe("Model Config check", () => {
  test("a role with no active model", async () => {
    const sheets = baseSheets();
    sheets[`${IDS.modelConfig}|Config`][4][3] = "NO";
    const outcome = await run({ sheets });
    expect(codes(outcome)).toEqual(["model_config_no_active_model"]);
    expect(outcome.problems[0].resource).toBe("role 'eval'");
  });

  test("role matched exactly, as the services do", async () => {
    const sheets = baseSheets();
    sheets[`${IDS.modelConfig}|Config`][2][0] = "Translate";
    expect(codes(await run({ sheets }))).toEqual(["model_config_no_active_model"]);
  });

  test("missing columns", async () => {
    const sheets = baseSheets();
    sheets[`${IDS.modelConfig}|Config`][0] = ["role", "provider", "model"];
    expect(codes(await run({ sheets }))).toEqual(["model_config_missing_columns"]);
  });
});

describe("Settings check", () => {
  const SETTINGS_KEY = `${IDS.modelConfig}|'Settings'!A:C`;
  const withSettings = (rows) => ({ ...baseSheets(), [SETTINGS_KEY]: rows });

  test("missing tab: reported, services use the defaults", async () => {
    const sheets = baseSheets();
    delete sheets[SETTINGS_KEY];
    expect(codes(await run({ sheets }))).toEqual(["settings_unreadable"]);
  });

  test("invalid and missing values, and a green above its yellow", async () => {
    const outcome = await run({ sheets: withSettings([
      ["setting", "value"],
      ["green_max_pages", "6"], ["yellow_max_pages", "5"],
      ["green_max_blocks", "lots"],
    ]) });
    expect(codes(outcome)).toEqual(["settings_invalid", "settings_missing", "settings_order"]);
    expect(outcome.problems[0].detail).toContain('green_max_blocks = "lots"');
    expect(outcome.problems[1].detail).toContain("yellow_max_blocks (200)");
    expect(outcome.problems[1].detail).not.toContain("green_max_blocks");
    expect(outcome.problems[2].detail).toBe("green_max_pages (6) should be below yellow_max_pages (5).");
  });

  test("wrong headers", async () => {
    expect(codes(await run({ sheets: withSettings([["name", "number"]]) }))).toEqual(["settings_missing_columns"]);
  });
});

describe("Processing Log check", () => {
  test("header row changed", async () => {
    const sheets = baseSheets();
    const key = `${IDS.processingLog}|'ProcessingLog'!A:L`;
    sheets[key][0] = [...rules.PROCESSING_LOG_HEADERS];
    sheets[key][0][9] = "Submitted By";
    const outcome = await run({ sheets });
    expect(codes(outcome)).toEqual(["processing_log_headers"]);
    expect(outcome.problems[0].detail).toContain("column J");
  });

  test("blank Submitted By in the last 24 hours, but not older rows", async () => {
    const sheets = baseSheets();
    const key = `${IDS.processingLog}|'ProcessingLog'!A:L`;
    sheets[key].push(
      ["id2", "new.pdf", toSerial(NOW - 2 * 3600 * 1000), "triggered", 1, "", "", "", "", ""],
      ["id3", "old.pdf", toSerial(NOW - 3 * MS_PER_DAY), "triggered", 1, "", "", "", "", ""],
      ["id4", "new.pdf", toSerial(NOW - 3600 * 1000), "extracted", 1, "", "", "", "", ""],
    );
    const outcome = await run({ sheets });
    expect(codes(outcome)).toEqual(["processing_log_blank_submitter"]);
    expect(outcome.problems[0].detail).toMatch(/^1 of 2 rows/);
    expect(outcome.problems[0].detail).toContain("new.pdf");
  });

  test("cellTime reads serial dates and date strings", () => {
    expect(cellTime(toSerial(NOW))).toBeCloseTo(NOW, -3);
    expect(cellTime("2026-10-28T12:00:00Z")).toBe(NOW);
    expect(cellTime("")).toBeNaN();
  });
});

describe("Refinement log check", () => {
  test("a tab whose header row changed, and a missing tab", async () => {
    const sheets = baseSheets();
    sheets[`${IDS.refinementLog}|'ModelFlagged'!1:1`] = [["Timestamp", "Source Text"]];
    delete sheets[`${IDS.refinementLog}|'OtherChanges'!1:1`];
    const outcome = await run({ sheets });
    expect(codes(outcome)).toEqual(["refinement_log_headers", "refinement_log_unreadable"]);
  });
});

describe("Eval results check", () => {
  test("tab not created yet is fine", async () => {
    const sheets = baseSheets();
    delete sheets["sheet-evals|'EvalQuality'!1:1"];
    expect((await run({ sheets })).problems).toEqual([]);
  });

  test("header row changed", async () => {
    const sheets = baseSheets();
    sheets["sheet-evals|'EvalQuality'!1:1"] = [["Timestamp", "Translation File ID"]];
    expect(codes(await run({ sheets }))).toEqual(["eval_results_headers"]);
  });
});

describe("Drive folders check", () => {
  test("missing, trashed, read-only, and a file instead of a folder", async () => {
    const folders = baseFolders();
    delete folders.f1;
    folders.f2.trashed = true;
    folders.f3.capabilities.canAddChildren = false;
    folders.f4.mimeType = "application/pdf";
    const outcome = await run({ folders });
    expect(codes(outcome)).toEqual([
      "drive_folder_unreadable", "drive_folder_trashed", "drive_folder_read_only", "drive_folder_not_folder",
    ]);
    expect(outcome.problems[0].resource).toContain("DRIVE_EXTRACTION_JSON_FOLDER_ID");
  });
});

test("an input folder only needs to be readable", async () => {
  const env = baseEnv();
  env.extract.DRIVE_INPUT_FOLDER_ID = "f-input";
  const folders = baseFolders();
  folders["f-input"] = { id: "f-input", name: "Input", mimeType: FOLDER, trashed: false, capabilities: { canAddChildren: false } };
  expect((await run({ env, folders })).problems).toEqual([]);
});

describe("Statutes check", () => {
  test("no statute files under the prefix", async () => {
    expect(codes(await run({ statuteFiles: ["statutes/md-labor-emply-t8.3/readme.pdf"] }))).toEqual(["statutes_empty"]);
  });

  test("uses STATUTES_GCS_PREFIX when set", async () => {
    const env = baseEnv();
    env.translate.STATUTES_GCS_PREFIX = "statutes/other/";
    const outcome = await run({ env });
    expect(codes(outcome)).toEqual(["statutes_empty"]);
    expect(outcome.problems[0].resource).toContain("statutes/other/");
  });
});

describe("Extract → Translate hand-off check", () => {
  test("topic missing", async () => {
    expect(codes(await run({ pubsub: { topics: {}, subscriptions: {} } }))).toEqual(["pubsub_topic_missing"]);
  });

  test("no subscription", async () => {
    expect(codes(await run({ pubsub: { topics: { [TOPIC]: [] }, subscriptions: {} } }))).toEqual(["pubsub_no_subscription"]);
  });

  test("no dead-letter policy", async () => {
    const pubsub = basePubSub();
    delete pubsub.subscriptions[SUBSCRIPTION].deadLetterPolicy;
    expect(codes(await run({ pubsub }))).toEqual(["pubsub_no_dead_letter"]);
  });

  test("no retry backoff", async () => {
    const pubsub = basePubSub();
    delete pubsub.subscriptions[SUBSCRIPTION].retryPolicy;
    expect(codes(await run({ pubsub }))).toEqual(["pubsub_no_retry_backoff"]);
  });

  test("nothing subscribes to the dead-letter topic", async () => {
    const pubsub = basePubSub();
    pubsub.topics[DEAD_LETTER_TOPIC] = [];
    expect(codes(await run({ pubsub }))).toEqual(["pubsub_dead_letter_unwatched"]);
  });

  test("can't read the dead-letter subscription", async () => {
    const pubsub = basePubSub();
    pubsub.pullErrors[HOLD_SUBSCRIPTION] = new Error("User not authorized to perform this action.");
    const outcome = await run({ pubsub });
    expect(codes(outcome)).toEqual(["pubsub_dead_letter_unreadable"]);
    expect(outcome.problems[0].detail).toContain("not authorized");
  });

  test("names the dead-lettered files and hands the messages back", async () => {
    const pubsub = basePubSub();
    pubsub.messages[HOLD_SUBSCRIPTION] = [deadLettered("big.docx", 0), deadLettered("big.docx", 1), deadLettered("flyer.pdf", 2)];
    const clients = fakeClients({ pubsub });
    const outcome = await runChecks({ project: PROJECT, region: REGION, clients, log: quiet, inputFolders: INPUT_FOLDERS });
    expect(codes(outcome)).toEqual(["pubsub_dead_lettered"]);
    expect(outcome.problems[0].detail).toBe("3 translation request(s) failed every attempt and were set aside: big.docx, flyer.pdf");
    // Peek only: the messages go straight back on the subscription
    expect(clients.pubsub.projects.subscriptions.modifyAckDeadline).toHaveBeenCalledWith({
      subscription: HOLD_SUBSCRIPTION,
      requestBody: { ackIds: ["ack-0", "ack-1", "ack-2"], ackDeadlineSeconds: 0 },
    });
  });

  test("shows 10+ when the dead-letter subscription has more than it looks at", async () => {
    const pubsub = basePubSub();
    pubsub.messages[HOLD_SUBSCRIPTION] = Array.from({ length: 12 }, (_, i) => deadLettered(`f${i}.pdf`, i));
    const outcome = await run({ pubsub });
    expect(outcome.problems[0].detail).toMatch(/^10\+ translation request/);
  });

  test("ack deadline too short", async () => {
    const pubsub = basePubSub();
    pubsub.subscriptions[SUBSCRIPTION].ackDeadlineSeconds = 10;
    const outcome = await run({ pubsub });
    expect(codes(outcome)).toEqual(["pubsub_ack_deadline_short"]);
    expect(outcome.problems[0].detail).toContain("10s");
  });
});

describe("Orchestrator queue check", () => {
  const HOUR = 60 * 60 * 1000;
  const logRow = (fileId, status, ageMs, error = "") =>
    [fileId, `${fileId}.pdf`, toSerial(NOW - ageMs), status, 100, error, "", "", "", "a@md.gov"];
  const withLog = (...rows) => {
    const sheets = baseSheets();
    sheets[`${IDS.processingLog}|'ProcessingLog'!A:L`] = [rules.PROCESSING_LOG_HEADERS, ...rows];
    return sheets;
  };
  const inputFile = (id, ageMs) => ({ id, name: `${id}.pdf`, createdTime: new Date(NOW - ageMs).toISOString() });

  test("reports a file the Orchestrator gave up on, with the last error", async () => {
    const outcome = await run({ sheets: withLog(
      logRow("f1", "failed", 3 * HOUR, "HTTP 503: first"),
      logRow("f1", "failed", 2 * HOUR, "HTTP 503: last"),
      logRow("f1", "extract-gave-up", 1 * HOUR, "Gave up after 3 failed attempts"),
      logRow("f1", "pl-eval-triggered", 3 * HOUR),
    ) });
    expect(codes(outcome)).toEqual(["orchestrator_gave_up"]);
    expect(outcome.problems[0].resource).toBe("f1.pdf (Extract)");
    expect(outcome.problems[0].detail).toContain("Last error: HTTP 503: last");
  });

  test("gave-up rows older than 24 hours aren't reported again", async () => {
    const outcome = await run({ sheets: withLog(logRow("f1", "pl-eval-gave-up", 30 * HOUR)) });
    expect(codes(outcome)).toEqual([]);
  });

  test("backlog: more than 30 files waiting", async () => {
    const files = Array.from({ length: 31 }, (_, i) => inputFile(`w${i}`, 10 * 60 * 1000));
    const outcome = await run({ inputFiles: { [INPUT_FOLDER]: files } });
    expect(codes(outcome)).toEqual(["queue_backlog"]);
    expect(outcome.problems[0].detail).toContain("31 files are waiting");
  });

  test("backlog: the oldest waiting file is over an hour old", async () => {
    const outcome = await run({ inputFiles: { [INPUT_FOLDER]: [inputFile("old", 3 * HOUR), inputFile("new", 60 * 1000)] } });
    expect(codes(outcome)).toEqual(["queue_stuck"]);
    expect(outcome.problems[0].detail).toContain("the oldest, old.pdf, was added 3 h 0 min ago");
  });

  test("files done for both services aren't waiting; done for only one still are", async () => {
    const outcome = await run({
      sheets: withLog(
        logRow("done", "triggered", 3 * HOUR), logRow("done", "pl-eval-triggered", 3 * HOUR),
        logRow("gaveup", "extract-gave-up", 30 * HOUR), logRow("gaveup", "pl-eval-triggered", 30 * HOUR),
        logRow("half", "extracted", 3 * HOUR),
      ),
      inputFiles: { [INPUT_FOLDER]: [inputFile("done", 3 * HOUR), inputFile("gaveup", 3 * HOUR), inputFile("half", 3 * HOUR)] },
    });
    expect(codes(outcome)).toEqual(["queue_stuck"]);
    expect(outcome.problems[0].detail).toMatch(/^1 file\(s\) waiting; the oldest, half\.pdf/);
  });

  test("checks every configured input folder, and reports one it can't read", async () => {
    const outcome = await run({
      inputFolders: [...INPUT_FOLDERS, { name: "INPUT_FOLDER_ID_CONTENT_TYPE_TWO", id: "gone" }],
    });
    expect(codes(outcome)).toEqual(["input_folder_unreadable"]);
    expect(outcome.problems[0].resource).toBe("input folder (INPUT_FOLDER_ID_CONTENT_TYPE_TWO)");
  });

  test("no input folder set on the health check: says the backlog isn't checked", async () => {
    const outcome = await run({ inputFolders: [] });
    expect(codes(outcome)).toEqual(["input_folders_not_set"]);
  });

  test("lists only the file types the Orchestrator sends, on Shared Drives too", async () => {
    const clients = fakeClients();
    await runChecks({ project: PROJECT, region: REGION, clients, log: quiet, inputFolders: INPUT_FOLDERS });
    const params = clients.drive.files.list.mock.calls[0][0];
    for (const type of rules.INPUT_MIME_TYPES) expect(params.q).toContain(`mimeType = '${type}'`);
    expect(params.q).toContain("trashed = false");
    expect(params).toEqual(expect.objectContaining({ supportsAllDrives: true, includeItemsFromAllDrives: true }));
  });

  test("input folders come from the health-check service's own settings", () => {
    const { inputFoldersFromEnv } = require("../health-check/run-checks");
    expect(inputFoldersFromEnv({ INPUT_FOLDER_ID: "a", INPUT_FOLDER_ID_CONTENT_TYPE_TWO: "" }))
      .toEqual([{ name: "INPUT_FOLDER_ID", id: "a" }]);
  });
});

describe("Logged problems check", () => {
  const inputProblem = (service, input, message) => ({
    matches: (f) => f.includes("input_problem"),
    resource: { labels: { service_name: service } },
    jsonPayload: { input_problem: input, message },
  });
  const webhookError = (message) => ({
    matches: (f) => f.includes("Chat webhook"),
    resource: { labels: { service_name: "translate" } },
    textPayload: message,
  });

  test("groups input problems by service and input, newest message first", async () => {
    const outcome = await run({ logEntries: [
      inputProblem("translate", "glossary", "newest"),
      inputProblem("translate", "glossary", "older"),
      inputProblem("extract", "model_config", "config gone"),
      webhookError("Chat webhook rejected with 403 Forbidden"),
    ] });
    expect(codes(outcome)).toEqual(["logged_input_problem", "logged_input_problem", "logged_chat_webhook_error"]);
    expect(outcome.problems[0].resource).toBe("translate: glossary");
    expect(outcome.problems[0].detail).toBe("2 times in the last 24 hours. Latest: newest");
  });

  test("reports Extract and Plain Language Eval failures by service, with the latest file and error", async () => {
    // Each service's real failure status: Plain Language Eval logs "pl-eval-failed"
    const STATUS = { extract: "failed", "plain-language-eval": "pl-eval-failed" };
    const failure = (service, file, error) => ({
      matches: (f) => f.includes("pipeline_stage") && f.includes(`"${STATUS[service]}"`) && f.includes("jsonPayload.status="),
      resource: { labels: { service_name: service } },
      jsonPayload: { pipeline_stage: service, status: STATUS[service], sourceFileName: file, error },
    });
    const outcome = await run({ logEntries: [
      failure("extract", "b.pdf", "LLM call failed: NotFoundError: 404"),
      failure("extract", "a.pdf", "LLM call failed: APITimeoutError"),
      failure("plain-language-eval", "c.pdf", "Prompt doc unreadable"),
    ] });
    expect(codes(outcome)).toEqual(["logged_stage_failures", "logged_stage_failures"]);
    expect(outcome.problems[0].resource).toBe("extract: failures");
    expect(outcome.problems[0].detail).toBe("2 times in the last 24 hours. Latest: b.pdf: LLM call failed: NotFoundError: 404");
    expect(outcome.problems[1].resource).toBe("plain-language-eval: failures");
  });

  test("the failures query covers Extract and Plain Language Eval only", async () => {
    const clients = fakeClients();
    await runChecks({ project: PROJECT, region: REGION, clients, log: quiet, inputFolders: INPUT_FOLDERS });
    const filters = clients.logging.entries.list.mock.calls.map((c) => c[0].requestBody.filter);
    expect(filters).toContainEqual(expect.stringContaining('jsonPayload.pipeline_stage=("extract" OR "plain-language-eval")'));
  });

  test("filters to the last 24 hours and skips the health check's own logs", async () => {
    const clients = fakeClients();
    await runChecks({ project: PROJECT, region: REGION, clients, log: quiet });
    const filters = clients.logging.entries.list.mock.calls.map((c) => c[0].requestBody.filter);
    const since = new Date(NOW - MS_PER_DAY).toISOString();
    for (const f of filters) expect(f).toContain(`timestamp>="${since}"`);
    // Only the pipeline's services: not health-check itself, not other services in the project
    for (const f of filters) {
      expect(f).toContain('resource.labels.service_name=("extract" OR "translate" OR "plain-language-eval" OR "eval-quality" OR "capture-feedback")');
    }
  });

  test("a Python traceback is shortened to its last line (the exception)", () => {
    const { messageOf } = require("../health-check/checks/logs");
    const text = 'Traceback (most recent call last):\n  File "app.py", line 1\n    x()\nRuntimeError: webhook 403\n';
    expect(messageOf({ textPayload: text })).toBe("RuntimeError: webhook 403");
  });
});

describe("crash isolation and the message", () => {
  test("a check that throws becomes check_crashed and the others still run", async () => {
    jest.spyOn(console, "error").mockImplementation();
    const boom = { name: "Boom", run: async () => { throw new Error("kaboom"); } };
    const fine = { name: "Fine", run: async () => [{ check: "Fine", resource: "x", status: "ok" }] };
    const log = jest.fn();
    const outcome = await runChecks({ project: PROJECT, region: REGION, clients: fakeClients(), checks: [boom, fine], log });
    expect(codes(outcome)).toEqual(["check_crashed"]);
    expect(outcome.results).toHaveLength(2);
    // One log line per check: the crashed one as a warning, the other as info
    expect(log.mock.calls.map((c) => [c[0], c[2].check, c[2].items])).toEqual([
      ["WARNING", "Boom", 1], ["INFO", "Fine", 1],
    ]);
  });

  test("problem message names the resource, what's wrong and what to do", async () => {
    const env = baseEnv();
    delete env.translate.GOOGLE_CHAT_WEBHOOK_URL;
    const text = formatReport(await run({ env }), "USDR");
    expect(text).toContain("1 problem found");
    expect(text).toContain("translate service");
    expect(text).toContain("GOOGLE_CHAT_WEBHOOK_URL isn't set");
    expect(text).toContain(`What to do: ${WHAT_TO_DO.env_var_missing}`);
  });
});

describe("healthCheck handler", () => {
  const originalEnv = process.env;
  let res;

  beforeEach(() => {
    process.env = { ...originalEnv };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    global.fetch = jest.fn().mockResolvedValue({ ok: true });
    jest.spyOn(console, "log").mockImplementation();
    jest.spyOn(console, "error").mockImplementation();
  });

  afterEach(() => {
    process.env = originalEnv;
    delete global.fetch;
  });

  test("responds 500 and posts nothing when not configured", async () => {
    delete process.env.HEALTH_CHECK_REGION;
    delete process.env.HEALTH_CHECK_CHAT_WEBHOOK_URL;
    const { healthCheck } = require("../health-check/index");
    await healthCheck({}, res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0].error).toContain("HEALTH_CHECK_REGION");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("access error messages", () => {
  const { describeAccessError } = require("../health-check/checks/access-errors");
  const err = (code, message = "x") => Object.assign(new Error(message), { code });

  test("403: exists but not shared", () => {
    expect(describeAccessError(err(403), "doc", "abc")).toMatch(/doesn't have access to doc abc .*isn't shared/);
  });

  test("404: wrong ID, deleted, or not shared", () => {
    expect(describeAccessError(err(404), "sheet", "abc")).toMatch(/^Sheet abc wasn't found: the ID is wrong, it was deleted, or it isn't shared/);
  });

  test("400 bad range: the tab doesn't exist", () => {
    expect(describeAccessError(err(400, "Unable to parse range: 'Config'!A:F"), "sheet", "abc"))
      .toBe("The tab doesn't exist in sheet abc (renamed or deleted?).");
  });

  test("anything else keeps Google's message", () => {
    expect(describeAccessError(err(500, "Backend error"), "folder", "abc")).toBe("Can't open folder abc: Backend error");
  });

  test("a renamed glossary tab is reported as a missing tab", async () => {
    const env = baseEnv();
    env.translate.GLOSSARY_SHEET_TAB = "Renamed";
    const outcome = await run({ env });
    expect(outcome.problems[0].detail).toBe(`The tab doesn't exist in sheet ${IDS.glossary} (renamed or deleted?).`);
  });
});
