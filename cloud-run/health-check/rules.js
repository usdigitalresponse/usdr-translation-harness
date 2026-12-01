// What each pipeline resource is expected to look like. These are copies of
// the rules in the services that own each resource (health-check deploys on its
// own, so it can't require their code); tests/test_health_check_rules.js fails
// if a copy stops matching its source.

// Cloud Run services the check inspects, and the env vars each needs to run.
// Optional settings (e.g. GLOSSARY_SHEET_TAB, which has a default) aren't listed.
const SERVICES = {
  extract: [
    "EXTRACTION_PROMPT_DOC_ID",
    "DRIVE_EXTRACTION_JSON_FOLDER_ID",
    "MODEL_CONFIG_SHEET_ID",
    "PROCESSING_LOG_SHEET_ID",
    "PUBSUB_TOPIC_EXTRACTION_COMPLETE",
    "GOOGLE_CHAT_WEBHOOK_URL",
  ],
  translate: [
    "TRANSLATION_PROMPT_DOC_ID",
    "GLOSSARY_SHEET_ID",
    "DRIVE_TRANSLATION_JSON_FOLDER_ID",
    "DRIVE_TRANSLATION_DOC_STAGING_FOLDER_ID",
    "DRIVE_TRANSLATION_DOC_FOLDER_ID",
    "MODEL_CONFIG_SHEET_ID",
    "PROCESSING_LOG_SHEET_ID",
    "STATUTES_GCS_BUCKET",
    "GOOGLE_CHAT_WEBHOOK_URL",
  ],
  "plain-language-eval": [
    "PLAIN_LANGUAGE_EVAL_PROMPT_DOC_ID",
    "MODEL_CONFIG_SHEET_ID",
    "PROCESSING_LOG_SHEET_ID",
    "DRIVE_PLAIN_LANGUAGE_EVAL_FOLDER_ID",
  ],
  "eval-quality": [
    "EVALUATION_RUBRIC_DOC_ID",
    "MODEL_CONFIG_SHEET_ID",
    "DRIVE_EVAL_RESULTS_FOLDER_ID",
    "EVAL_QUALITY_RESULTS_SHEET_ID",
  ],
  "capture-feedback": [
    "DERIVED_GLOSSARY_SHEET_ID",
    "DRIVE_FEEDBACK_FOLDER_ID",
  ],
};

// Env vars that hold a prompt or rubric Google Doc ID. Matched by pattern, so a
// new prompt (e.g. one per department) is picked up without a code change.
const DOC_ID_ENV_PATTERN = /(_PROMPT_DOC_ID|_RUBRIC_DOC_ID)(_|$)/;

// Glossary (source: translate/prompt-assembly.js)
const GLOSSARY_SHEET_ENV = "GLOSSARY_SHEET_ID";
const GLOSSARY_TAB_ENV = "GLOSSARY_SHEET_TAB";
const DEFAULT_GLOSSARY_SHEET_TAB = "FAMLI Spanish Glossary";
const GLOSSARY_SHEET_COLUMNS = "A:I";
const GLOSSARY_ENGLISH_TERM = "english term";
// Columns Translate reads; "status" is optional there, so it isn't required here
const GLOSSARY_REQUIRED_COLUMNS = [
  GLOSSARY_ENGLISH_TERM,
  "acronym or abbreviation",
  "approved spanish",
  "forbidden terms",
  "definition/context",
  "example english",
  "example spanish",
  "notes",
];

// Model Config (source: translate/loaders.js)
const MODEL_CONFIG_SHEET_ENV = "MODEL_CONFIG_SHEET_ID";
const MODEL_CONFIG_SHEET_RANGE = "Config";
const MODEL_CONFIG_REQUIRED_COLUMNS = ["role", "provider", "model", "active"];

// Settings tab of the Model Config sheet (source: SETTING_DEFAULTS in
// extract/loaders.py, translate/loaders.js, eval/quality/quality_loaders.py).
// The services fall back to these defaults when a value is missing or invalid.
const SETTINGS_TAB = "Settings";
const SETTING_COLUMNS = ["setting", "value"];
const SETTING_DEFAULTS = {
  green_max_pages: 2,
  yellow_max_pages: 5,
  green_max_blocks: 120,
  yellow_max_blocks: 200,
  words_per_page: 500,
  eval_rerun_limit: 100,
};
// Each green limit must be below its yellow limit
const SETTING_ORDER = [["green_max_pages", "yellow_max_pages"], ["green_max_blocks", "yellow_max_blocks"]];
const MODEL_CONFIG_ACTIVE_YES = "YES";
// The Model Config role each service picks its models by
const SERVICE_ROLES = {
  extract: "extract",
  translate: "translate",
  "plain-language-eval": "plain-language-eval",
  "eval-quality": "eval",
};

// Processing Log (source: apps-script/orchestrator/orchestrator.js)
const PROCESSING_LOG_SHEET_ENV = "PROCESSING_LOG_SHEET_ID";
const PROCESSING_LOG_TAB = "ProcessingLog";
const PROCESSING_LOG_HEADERS = [
  "fileId", "fileName", "processedAt", "status", "durationMs", "errorDetails",
  "outputJsonId", "provider", "model", "submittedBy", "outputDocUrl", "outputDocId",
];
// Rows the Orchestrator writes, which always carry the submitter's email
const ORCHESTRATOR_STATUSES = ["triggered", "pl-eval-triggered"];
// Rows that mean a file is done for a service, so it isn't waiting (source:
// EXTRACT_STATUSES / PL_EVAL_STATUSES in apps-script/orchestrator/orchestrator.js)
const EXTRACT_DONE_STATUSES = ["triggered", "complete", "extracted", "extract-gave-up"];
const PL_EVAL_DONE_STATUSES = ["pl-eval-triggered", "pl-eval-complete", "pl-eval-gave-up"];
// The Orchestrator's give-up rows, and the failed rows that led to each
const GAVE_UP_STATUSES = {
  "extract-gave-up": { service: "Extract", failedStatus: "failed" },
  "pl-eval-gave-up": { service: "Plain Language Eval", failedStatus: "pl-eval-failed" },
};
// File types the Orchestrator sends (source: SUPPORTED_MIME_TYPES there)
const INPUT_MIME_TYPES = [
  "application/pdf",
  "application/vnd.google-apps.document",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
];

// The Orchestrator's input folders. Their IDs are Orchestrator Script
// Properties, which the health check can't read, so the health-check service
// has its own copies under the same names. Change both together.
// The Orchestrator's default input folder (its LEGACY_INPUT_FOLDER_KEY); with a
// routing sheet, the routed folders are added from the sheet (checks/routing.js)
const INPUT_FOLDER_ENVS = ["INPUT_FOLDER_ID"];
// The Orchestrator's routing sheet (its ROUTING_SHEET_ID Script Property),
// copied to the health-check service. Unset: routing off, nothing to check
const ROUTING_SHEET_ENV = "ROUTING_SHEET_ID";

// pipeline_stage values of the services' structured failure logs
const FAILURE_LOG_STAGES = ["extract", "plain-language-eval"];

// Refinement log (source: capture-feedback/glossary-writer.js, decisions.js)
const REFINEMENT_LOG_SHEET_ENV = "DERIVED_GLOSSARY_SHEET_ID";
const REFINEMENT_LOG_TABS = ["Reviewed", "ModelFlagged", "OtherChanges"];
const REFINEMENT_LOG_HEADERS = [
  "Timestamp", "Reviewer Email", "AI Term", "Reviewer Term", "Block ID", "Review Signal",
  "AI Sentence", "Doc URL", "Translation JSON URL", "Content Type", "English Source",
  "Reviewer Sentence",
];

// Eval Quality results (source: eval/quality/quality_loaders.py). The service
// creates the tab and header if they're missing, but never checks an existing one.
const EVAL_RESULTS_SHEET_ENV = "EVAL_QUALITY_RESULTS_SHEET_ID";
const EVAL_RESULTS_TAB = "EvalQuality";
const EVAL_RESULTS_HEADERS = [
  "Timestamp", "Document ID", "Provider", "Model", "Weighted Overall", "Priority",
  "Accuracy & Relevance", "Clarity & Simplicity", "Cultural Sensitivity",
  "Active Voice & Tone", "Consistency & Style", "Result File ID",
];

// Drive folders the services use: every DRIVE_*_FOLDER_ID setting. Input
// folders are only read, so they don't need to be writable.
const DRIVE_FOLDER_ENV_PATTERN = /^DRIVE_\w+_FOLDER_ID$/;
const READ_ONLY_FOLDER_ENV_PATTERN = /_INPUT_/;

// Statutes (source: translate/loaders.js loadStatutes)
const STATUTES_BUCKET_ENV = "STATUTES_GCS_BUCKET";
const STATUTES_PREFIX_ENV = "STATUTES_GCS_PREFIX";
const DEFAULT_STATUTES_PREFIX = "statutes/md-labor-emply-t8.3/";
const STATUTE_FILE_EXTENSIONS = [".txt", ".md"];

// Extract -> Translate hand-off (source: extract/main.py; ack deadline from
// setup guide 5: Translate can take up to its 600s timeout, and a shorter
// deadline makes Pub/Sub redeliver, translating the same file twice)
const PUBSUB_TOPIC_ENV = "PUBSUB_TOPIC_EXTRACTION_COMPLETE";
const MIN_ACK_DEADLINE_SECONDS = 600;
// Dead-letter safeguards (setup guide 5, added 2026-11-11): without a policy, a
// message Translate can't finish is redelivered until it expires, each time a
// full, billed model call. Dead-lettered messages are kept on a subscription of
// the dead-letter topic; the check looks at up to this many to name the files.
const DEAD_LETTER_PEEK_MAX = 10;

module.exports = {
  SERVICES,
  DOC_ID_ENV_PATTERN,
  GLOSSARY_SHEET_ENV,
  GLOSSARY_TAB_ENV,
  DEFAULT_GLOSSARY_SHEET_TAB,
  GLOSSARY_SHEET_COLUMNS,
  GLOSSARY_ENGLISH_TERM,
  GLOSSARY_REQUIRED_COLUMNS,
  MODEL_CONFIG_SHEET_ENV,
  MODEL_CONFIG_SHEET_RANGE,
  MODEL_CONFIG_REQUIRED_COLUMNS,
  SETTINGS_TAB,
  SETTING_COLUMNS,
  SETTING_DEFAULTS,
  SETTING_ORDER,
  MODEL_CONFIG_ACTIVE_YES,
  SERVICE_ROLES,
  PROCESSING_LOG_SHEET_ENV,
  PROCESSING_LOG_TAB,
  PROCESSING_LOG_HEADERS,
  ORCHESTRATOR_STATUSES,
  EXTRACT_DONE_STATUSES,
  PL_EVAL_DONE_STATUSES,
  GAVE_UP_STATUSES,
  INPUT_MIME_TYPES,
  INPUT_FOLDER_ENVS,
  ROUTING_SHEET_ENV,
  FAILURE_LOG_STAGES,
  REFINEMENT_LOG_SHEET_ENV,
  REFINEMENT_LOG_TABS,
  REFINEMENT_LOG_HEADERS,
  EVAL_RESULTS_SHEET_ENV,
  EVAL_RESULTS_TAB,
  EVAL_RESULTS_HEADERS,
  DRIVE_FOLDER_ENV_PATTERN,
  READ_ONLY_FOLDER_ENV_PATTERN,
  STATUTES_BUCKET_ENV,
  STATUTES_PREFIX_ENV,
  DEFAULT_STATUTES_PREFIX,
  STATUTE_FILE_EXTENSIONS,
  PUBSUB_TOPIC_ENV,
  MIN_ACK_DEADLINE_SECONDS,
  DEAD_LETTER_PEEK_MAX,
};
