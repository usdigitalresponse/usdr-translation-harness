# Orchestrator (Apps Script)

Standalone Apps Script project that drives the pipeline's entry point and one of
its automated eval triggers.

Two responsibilities:

1. **Drive folder watcher** — on a 5-minute time trigger, `watchForNewFiles`
   scans the input folder(s) (`INPUT_FOLDER_ID`, or every active row of the
   routing sheet; see "Routing sheet") for PDFs / Google Docs / DOCX and fires the Extract
   and Plain-Language Eval Cloud Run functions (fire-and-forget, `202`), logging
   each attempt to the Processing Log sheet. Each file gets at most 3 attempts
   per service, and at most 10 files are sent per run (see "Limits" below).
2. **Model-change detection** — an installable `onEdit` trigger on the model
   config sheet (`onConfigEdit`) fires the **Drift eval** whenever an edit
   changes the active model(s) it depends on.
3. **Weekly drift cadence** — a weekly time trigger (`runWeeklyDrift`) fires the
   same Drift eval on a schedule, and backstops config changes made outside the
   Sheet UI (which the `onEdit` trigger can't see).

## Processing Log header check

Every service writes to the Processing Log by column position, and the watcher
finds already-processed files by position too. So each run, `getProcessedFileIds`
checks row 1 of the `ProcessingLog` tab against `PROCESSING_LOG_HEADERS`
(case-insensitive; extra columns after L are fine):

`fileId, fileName, processedAt, status, durationMs, errorDetails, outputJsonId, provider, model, submittedBy, outputDocUrl, outputDocId`

If it doesn't match, the run throws (Executions shows **Failed** with the
expected and found headers) and no files are sent, so a renamed or inserted
column can't scramble rows or make the watcher re-send every input file.

**Optional column M, `routePath`:** with a routing sheet, the watcher writes the
routing row's Folder Path there on its own rows (`triggered`, `failed`,
gave-up), but only when row 1 has `routePath` in column M. Add the header
before turning routing on; a log without it (or with another column there) is
left as it is.

## Limits

Extract and Plain-Language Eval both call a model (billed) for PDFs, so the
watcher caps how often a file is sent:

- **3 attempts per file, per service.** Each run counts a file's `failed` /
  `pl-eval-failed` rows. A non-202 usually means the service didn't start (no
  model call), but a call can start the service and still error in UrlFetch,
  and that resend is billed. After 3 failed rows the watcher appends a
  `extract-gave-up` / `pl-eval-gave-up` row (logged as an error) and never sends that
  file to that service again. To retry, upload the file again (a new copy gets
  a new file ID).
- **10 files per run**, across all input folders (`MAX_FILES_PER_RUN`). Files
  already done don't count. The rest wait for the next 5-minute run; the run
  logs how many are waiting.
- **One run at a time.** `watchForNewFiles` takes a script lock; if the
  previous run is still going, the new one skips, so no file is sent twice.
  A skip is logged as an error ("still in progress; skipping") so repeated
  skips stand out; the run still shows as Completed. The script lock covers
  the whole project, so no other function should take it.

## Script Properties

Set under Project Settings → Script Properties (values come from the repo `.env`).

| Property | Used by | Description |
|---|---|---|
| `INPUT_FOLDER_ID` | watcher | Drive folder watched for incoming files when `ROUTING_SHEET_ID` isn't set (ignored when it is) |
| `ROUTING_SHEET_ID` | watcher | Optional. The routing spreadsheet (see "Routing sheet"). Unset: watch `INPUT_FOLDER_ID` only, as before. Unsetting it is also the rollback |
| `EXTRACT_FUNCTION_URL` | watcher | Extract Cloud Run URL |
| `PLAIN_LANGUAGE_EVAL_FUNCTION_URL` | watcher | Plain-Language Eval Cloud Run URL |
| `PROCESSING_LOG_SHEET_ID` | watcher | Processing Log sheet (tab `ProcessingLog`) |
| `MODEL_CONFIG_SHEET_ID` | model-change | The model config spreadsheet (tab `Config`) to watch |
| `EVAL_DRIFT_FUNCTION_URL` | model-change, weekly | Drift eval Cloud Run URL to POST |
| `LAST_ACTIVE_MODEL_SIGNATURE` | model-change | Managed automatically — the last-seen active-model fingerprint (do not set by hand) |

If `EXTRACT_FUNCTION_URL`, `PLAIN_LANGUAGE_EVAL_FUNCTION_URL` or `PROCESSING_LOG_SHEET_ID`
is missing, every watcher run throws (Executions shows **Failed**, naming the missing
properties, and the trigger owner gets Google's failure email) and no files are sent.

## Setup

Push the code (`clasp push`), then from the Apps Script editor run each setup
function once and approve the OAuth consent:

- **`createTimeTrigger`** — installs the 5-minute `watchForNewFiles` trigger.
- **`createConfigTrigger`** — installs the `onConfigEdit` trigger on
  `MODEL_CONFIG_SHEET_ID` and seeds the baseline signature. Requires the
  installing account to have access to the config sheet; the trigger then fires
  on edits by anyone and runs as that account. Prefer a shared/service account
  over a personal one so it survives staff changes.
- **`createDriftWeeklyTrigger`** — installs the weekly `runWeeklyDrift` time
  trigger (Mondays ~09:00, script timezone).

Each `create…Trigger` removes any existing trigger for its handler before
creating a new one, so re-running them won't stack duplicates.

## How model-change detection works

`onConfigEdit` doesn't inspect the edited cell. On any edit to the config sheet
it recomputes a **signature** of the active models in the `translate` and `eval`
roles (the only roles the drift eval exercises) — a sorted
`role:provider:model` join — and compares it to the stored
`LAST_ACTIVE_MODEL_SIGNATURE`:

- **unchanged** → no-op (unrelated edits and multi-cell edits are ignored);
- **changed** → POST `{ "trigger": "model_change" }` to the drift function with a
  Cloud Run identity token, and record the new signature **only on success** so a
  transient failure retries on the next edit.

Only human edits made in the Sheet UI fire an installable `onEdit`; a config
change made programmatically via the Sheets API would **not** trigger it (the
weekly scheduled drift run is the backstop for that case).

## Routing sheet

With the `ROUTING_SHEET_ID` script property set, `routing.js` reads the routing
spreadsheet into **routes** each run: which input folders to watch, and which
prompts, glossary, rubric and output folder each one uses. The watcher watches
every active row's input folder (that folder only; a subfolder is its own row)
and sends the row's route with each file (`route` in the payload below), so
every service uses the same settings for that file even if the sheet is edited
while it's in flight. Unset: the watcher watches `INPUT_FOLDER_ID` and sends
no route, exactly as before.

**Default folder:** with routing on, `INPUT_FOLDER_ID` stays watched as a
catch-all, with no route (the services' default settings), unless a routing row
uses it as its Input (then that row's settings apply). A file dropped in the
"old" folder still gets translated.

**Fall back, don't stop:** a broken or empty Output, prompt, rubric or glossary
cell (or a Statutes value other than YES / NO) doesn't stop a row. That part of
the route is left empty and the service uses its default (today's settings);
the route's `warnings` say what fell back, the run logs them as warnings, and
they're saved with the route in the extraction and translation JSON. Better a
translation (the document fit check flags a poor match) than files stuck on a
routing-sheet mistake.

Extract uses the route's extraction prompt; Translate its prompt, glossary,
statutes setting and output folder (see their READMEs). Eval Quality's rubric
per route is still to come; until then evals use the default rubric.

**Before turning it on**, set the `ROUTING_SHEET_ID_TO_TEST` Script Property
to the sheet's ID (only `testRouting` reads it; routing stays off) and run
`testRouting` in the Apps Script editor (in `test-helpers.js`): it lists each route with the name of every
linked folder, doc and glossary (so a wrong link stands out), and every
problem, without sending anything.

**When something's wrong:**
- The routing tab missing, or missing a required column: every run fails
  (Executions shows **Failed**) and nothing is sent, since no folder can be routed.
- Only three things stop a row: an empty or broken **Input** link (there's no
  folder to watch, so the row isn't watched; logged each run), an **input
  folder shared** by two active rows (a file there could belong to either), and
  an **unsupported language** (only Spanish today; a Spanish translation of a
  Chinese request would be wrong). For the last two, that folder's new files
  **wait**: not sent and not logged as failed, so fixing the sheet lets them
  through. Each run logs an error naming the row, the problem and how many
  files are waiting.
- Rows whose Active isn't `YES` aren't watched; files left in their folders wait
  silently until the row is reactivated.

**Who can edit the routing sheet matters:** its links decide which prompts and
glossaries the services read and which folder outputs go to, like the Model
Config sheet. Keep edit access to maintainers (protect the admin tabs if the
front door's Start tab is shared more widely).

The code relies on this tab name and these headers. Headers are matched by name
(case and spacing don't matter, any order, extra columns are fine).

**`Routing (admin)`**: one row per input folder.

| Column | Required | Meaning |
|---|---|---|
| Folder Path | yes | The row's label and the Start tab's key, e.g. `Input Documents/Child Support/Spanish`. Blank on an active row with an Input: watched under a placeholder label, with a warning |
| Program | yes | e.g. FAMLI, Child Support |
| Language | no | Only `Spanish` is supported (blank = Spanish) |
| Content Type, Audience | no | Recorded with the translation |
| Extraction Prompt, Translation Prompt, Rubric | yes | Google Doc links (empty or broken: the default, with a warning) |
| Glossary | yes | A spreadsheet link, or `N/A` for no glossary (empty or broken: the default, with a warning) |
| Glossary Tabs | no | Tabs of that spreadsheet to use, comma-separated (combined in that order); blank = the first tab |
| Statutes | no | `YES` to include statutes (FAMLI only today); a blank cell = NO; anything else: the default (on), with a warning. No Statutes column at all = the default (on) for every row |
| Fit Description | no | Plain-language description of documents that belong here (for the document fit check) |
| Active | yes | Only `YES` rows are used |
| Input | yes | Drive folder link (the folder watched; can't fall back) |
| Output | yes | Drive folder link (empty or broken: the default, with a warning) |

Links can be plain URLs, bare Drive IDs, or text linked to the URL (the
pipeline reads the link behind the text). Smart chips (the file cards Sheets
offers when you paste a Drive link) are untested: decline the chip, or check
with `testRouting`. Input and Output should be plain URLs
anyway: the Start tab's folder buttons read the cell's text.

## Cross-component interfaces

| Caller | Callee | Contract |
|---|---|---|
| Orchestrator | Extract | `POST { fileId, fileName, mimeType, contentType, submittedByEmail, submittedByName, route? }` → `202`. `contentType` is always `public_flyer`; `route` (shape in `routing.js`) only with a routing sheet |
| Orchestrator | Plain-Language Eval | Same payload as Extract (`route` ignored) → `202` |
| Orchestrator | Eval: Drift | `POST { trigger: "model_change" \| "weekly" }` → `202` (fire-and-forget) |

## Files

| File | Purpose |
|---|---|
| `orchestrator.js` | Drive folder watcher, processing log, model-change detection |
| `routing.js` | Parses the routing spreadsheet into routes (pure; see "Routing sheet") |
| `test-helpers.js` | Manual/integration test functions (run from the Apps Script editor against real Google services) |
| `appsscript.json` | Manifest — scopes, triggers, time zone |

## Testing

Pure logic (config parsing, dedup sets, attempt cap, per-run limit, the model signature, routing sheet parsing) is covered by Jest:

```sh
cd apps-script && npm test
```

Manual/integration functions live in `test-helpers.js` (run from the Apps Script
editor against real Google services).
