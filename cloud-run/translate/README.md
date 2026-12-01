# Translate

Translates extracted content using an LLM and creates output Google Docs with a two-column English/Spanish table.

## How it works

1. Receives a Pub/Sub push message (or direct HTTP POST) with the extraction JSON location
2. Downloads the extraction JSON from Google Drive
3. Assembles the translation prompt from (the extraction's `route`, if any, decides which; see "Routes"):
   - A system prompt (stored as a Google Doc; only its first tab is read)
   - The glossary (read from a Google Sheet)
   - Statute references (FAMLI; on unless the route says Statutes NO)
   - The extracted text blocks
   - A `<document_fit>` section (`DOCUMENT_FIT_INSTRUCTION` in `prompt-assembly.js`, appended in code, not in the prompt doc): the model sets `metadata.document_fit` to `{matches, note}`, saying whether the document is the kind of material the prompt is written for (for example, a technical form submitted as a public flyer is not), and translates the whole document either way. With a route, fit is judged against the routing-sheet row instead of the prompt's wording (`documentFitInstruction`): "This document was submitted for program: …, content type: …, audience: …." plus its Fit Description ("Documents that belong here: …"), so a prompt shared by several programs doesn't make every other program's documents look like misfits. An audience of Default or General is left out; a route with none of these uses the plain instruction
4. Calls the LLM for translation
5. Validates the output against a JSON schema
6. Creates a Google Doc in the output Drive folder (the route's, else `DRIVE_TRANSLATION_DOC_FOLDER_ID`) with the translated content in a two-column table (English source | Spanish translation)

   Notes for the reviewer go between the title and the table, as italic paragraphs (never in the table: the add-on and Capture Feedback read the first table): a size note when Extract sized the document yellow ("This document is larger than the pilot is designed for (4 pages, 150 separate pieces of text)…"; "about N pages" for Word, whose page count is estimated), and a fit note when `document_fit.matches` is false (the model's note, after "This may not be the kind of document this translation setup is designed for: "). Chunked translations are a misfit if any chunk says so, with the distinct notes joined.

   Processing Log rows: a `translated` (or `failed`) row as soon as each model's translation JSON is saved (translation JSON ID in `outputJsonId`), then a second row once its doc step finishes: `doc-created` with the doc's URL in `outputDocUrl` (clickable in the sheet) and its ID in `outputDocId`, or `doc-failed` with the error. Both are appended (the sheet is never edited in place), so a doc failure or a timeout during the doc build still leaves the `translated` row. The doc step is also logged as a structured entry with `pipeline_stage: "translate_doc"` (`status`, `docId`, `translationFileId`, `duration_ms`).
7. Sets a `usdr_translation_review` Drive file property on the output doc so the Editor Add-on can find the translation JSON
8. Writes the full translation JSON to Drive
9. Posts a "translation ready" (or doc-creation failure) message to a Google Chat space via an incoming webhook (`GOOGLE_CHAT_WEBHOOK_URL`); skipped if unset. The "translation ready" message starts with a `User: Name (email)` line for the submitter (whichever part is known; omitted if neither)

## Pub/Sub retries

Translate is triggered by a Pub/Sub push subscription on `extraction-complete`. Any non-2xx response (including Cloud Run's own 504 when a request hits the 600 s limit) makes Pub/Sub redeliver the message, and each delivery is a full, billed model call. So the subscription needs:

- **Ack deadline 600 s** (Pub/Sub's maximum), so a translation still in progress isn't redelivered
- **Dead-letter policy:** after 5 delivery attempts the message moves to the `translate-deadletter` topic (kept for a week by the `translate-deadletter-hold` subscription) instead of retrying until it expires
- **Retry backoff:** 10 s to 600 s between attempts, instead of immediate redelivery

Inside a request, only fast, temporary model errors are retried (see "Model call retries" below); otherwise Pub/Sub's capped redelivery is the only retry. Setup commands: the Translate setup guide ("Add a dead-letter policy and retry backoff").

### Stop or retry

Translate decides whether a failed request is worth redelivering, so failures that would just fail again aren't re-billed up to 5 times:

- **Retry (500, Pub/Sub redelivers):** temporary problems: a Drive, Docs or Sheets hiccup (429, 5xx, network) while loading the extraction, prompt, glossary or config, or every model failing with a temporary error (rate limit, overload, connection) even after the in-request retries.
- **Stop (200 with `status: "failed"`, `retry: false`):** everything else, e.g. a timeout, cut-off, incomplete or invalid output, a missing or unshared prompt doc, a config problem, or no active models. If one model fails temporarily and another fails permanently, it also stops, since a redelivery would re-bill the permanent one. Translate appends a `failed` Processing Log row, posts "Translation failed … It won't be retried automatically" to the Chat space, and logs the error with `retryable: false`. The Chat notice gives a plain-language reason (e.g. "The translation model in Model Config wasn't found. Check the model name."), one line per model if they failed differently; the technical error stays in the Processing Log row and logs. Reasons are worked out from the error's class or status in `failure-reasons.js`.
- **Never retried:** failures after model work was already billed: saving output (translation JSON, raw output, doc) after a model call succeeded ("failed after translating"), or one chunk failing after others finished ("1 of 4 chunks failed"; Translate waits for all chunks first). A chunked run is retryable only if every chunk failed temporarily.

**Timeout:** each model call times out at 540 s (`LLM_TIMEOUT_MS`), under Cloud Run's 600 s limit, so a slow call fails inside Translate and is recorded instead of the request being cut off with a 504 (and redelivered). Retries and the Vertex → direct fallback each get the full 540 s, so a rare request can still run past 600 s; the dead-letter policy caps those at 5 attempts.

## Model call retries

The SDKs' own retries are off (Claude's default is 2 retries, including on timeouts, and each retry of a timed-out call is billed). Instead, every model call goes through `withModelRetry` in `llm.js`:

- **Retried** (up to 2 times, waiting 5 s then 15 s): rate limit (429), overloaded (529), 502 / 503, and network errors, **only if the attempt failed within 30 s**. A slower failure may have happened mid-generation, which is already billed.
- **Not retried:** timeouts, other HTTP errors (400, 500…), and bad output.
- When a call needed retries, its log entry includes `model_retries`. `duration_ms` covers the whole call: fallback, retries and the waits between them.

The same rule is in each model-calling service's `llm` module.

## Pilot size limit (backstop)

Extract applies the size limits (see the Extract README). Translate re-checks the block count against `yellow_max_blocks` from the Settings tab, for an extraction made before the limit existed or a settings change in between: over it, it stops without calling a model (reason "too many separate pieces of text…"). The extraction's `size` (or just the block count, for an older extraction) is saved in the translation JSON as `size`, for metrics by size. Each model's structured log entry includes `size_category` (`green` / `yellow`, or `unknown` for an older extraction) and `document_fit` (`fits` / `misfit` / `unknown`), so runs can be split by them.

## Routes

With a routing sheet, Extract saves the file's routing-sheet row in the extraction JSON as `route` (shape in `apps-script/orchestrator/routing.js`). Translate reads it from there (not from the Pub/Sub message) and uses:

| Route field | Used for | `null` (blank or broken in the sheet), or no route |
|---|---|---|
| `translationPrompt.docId` | the prompt doc | `TRANSLATION_PROMPT_DOC_ID` |
| `glossary` `{ sheetId, tabs }` | the glossary: each listed tab (or the first tab), combined in order, each checked like the default | `GLOSSARY_SHEET_ID` / `GLOSSARY_SHEET_TAB`. `"none"` (N/A in the sheet) means no glossary |
| `statutes` | include statutes or not (a blank Statutes cell in the sheet = NO) | on (today's behavior): `null` here means the cell wasn't YES / NO / blank, or the sheet has no Statutes column |
| `outputFolderId` | where the review doc goes | `DRIVE_TRANSLATION_DOC_FOLDER_ID` |

**Fall back, don't fail:** if the route's prompt doc or glossary can't be read (missing, not shared, a renamed tab), Translate uses the default, logs a warning (`Route <path>: …`) and records why in the translation JSON's `routeFallbacks`. If the route's output folder can't be used (404 / 403), the doc goes to the default output folder (logged). A temporary Google error (429, 5xx, a network failure, or a 403 whose reason is a rate limit) still gets a Pub/Sub retry, not a fallback; and if the default can't be read either, it fails as before.

The translation JSON saves `route` (and `routeFallbacks` when something fell back), so you can see which settings a translation used. Without a route, nothing changes. Every translation JSON also saves `translationPromptDocId`, the prompt doc actually used (the route's, or `TRANSLATION_PROMPT_DOC_ID`); the add-on's "View prompt" link opens it.

## HTTP interface

Accepts either a Pub/Sub push envelope or a direct POST:

```
POST { extractionFileId, sourceFileName, sourceFileId?, contentType?, submittedByEmail?, submittedByName? }
       (contentType is recorded in the translation JSON; it no longer picks the prompt: the route does)
→ 200 with translation results JSON
→ 200 { status: "failed", retry: false, error, ... } for a failure that won't be retried (recorded and notified)
→ 500 { error, retry: true } for a temporary failure (Pub/Sub redelivers)
```

Synchronous — the function returns after the output doc is created.

## Files

| File | Purpose |
|---|---|
| `index.js` | HTTP entrypoint, orchestration |
| `prompt-assembly.js` | Builds the full prompt: system prompt + glossary + statutes + extraction context |
| `llm.js` | LLM provider calls (Claude, Gemini) via Vertex AI or the direct APIs |
| `chunking.js` | Splits large documents into parallel model calls (`CHUNK_SIZE` translatable blocks each, at most `MAX_PARALLEL_CHUNKS`) and merges the results |
| `doc-writer.js` | Creates the output Google Doc: title, reviewer notes (size and document fit), and the two-column translation table |
| `loaders.js` | Google Drive and config I/O, output writing |
| `notifier.js` | Google Chat notifications via an incoming webhook |
| `retry.js` | Retry wrapper for transient failures |
| `errors.js` | Error classes for Translate's failure kinds (invalid or incomplete output, Model Config problem, missing setting, already billed) |
| `failure-reasons.js` | Plain-language failure reasons for the Chat notice |
| `translation-schema-*.json` | JSON schemas for validating LLM output |
| `extraction-context.md` | Prompt fragment: instructions for handling extracted text blocks |
| `prompt-statute-additions.md` | Prompt fragment: statute reference instructions |

## Glossary

By default, read from the `GLOSSARY_SHEET_TAB` tab (default `FAMLI Spanish Glossary`) of `GLOSSARY_SHEET_ID`, columns A:I; a route can name another glossary and tabs (see "Routes"). **Row 1 must be the header row**, with these column names (case-insensitive): English Term, Acronym or Abbreviation, Approved Spanish, Forbidden Terms, Definition/Context, Example English, Example Spanish, Notes. Status is in the sheet but not read (it's currently unused; draft and approved entries are treated the same). Rows without an English Term are skipped.

Each translation logs `Glossary: N entries included in the prompt (…with forbidden terms; …rows skipped; …rows read)`, and the structured log line includes `glossary_entries` and `glossary_entries_with_forbidden`.

If the glossary can't be used as expected, Translate continues without it (or without the missing fields) and logs a structured **ERROR** with an `input_problem: "glossary"` field and a message starting `Translation input problem (glossary):`. All input problems (glossary, statutes, Model Config) share the `input_problem` field, so one log-based alert on `jsonPayload.input_problem:*` catches them. This happens when:
- the tab can't be read (e.g. renamed tab, missing access)
- expected columns are missing from row 1 (e.g. a row above the headers, or a renamed column); the log lists `missing_columns` and `found_headers`
- no entries made it into the prompt

## Statutes

Statute files are read from `STATUTES_GCS_BUCKET` under `STATUTES_GCS_PREFIX` (default `statutes/md-labor-emply-t8.3/`). Each translation logs `Statutes: N sections included in the prompt`. If the files can't be read or none are found, Translate continues without statutes and logs a structured **ERROR** with `input_problem: "statutes"` (the bucket and prefix are in `statutes_bucket` / `statutes_prefix`).

## Model Config sheet

Models come from the `Config` tab of the Model Config sheet (all columns, matched by header name) (`MODEL_CONFIG_SHEET_ID`). **Row 1 must be the header row** and include `Role`, `Provider`, `Model`, and `Active` (case-insensitive). Without `MODEL_CONFIG_SHEET_ID`, the service uses `fixtures/config.json` for local development, but **on Cloud Run a missing `MODEL_CONFIG_SHEET_ID` is an error** so a deploy that loses its env vars can't run on test models.

Optional column per model row:

| Column | Meaning |
|---|---|
| `Effort` | Claude: `output_config.effort` (`low`…`max`). Gemini: thinking level, `low`, `medium` or `high` (other values fail that model's run). Blank = model default. `gemini-4-carbon` needs `low`: with its default thinking it often returns only the first few blocks. |

Documents with more than 110 translatable blocks (`CHUNK_SIZE` in `chunking.js`) are translated in parallel calls of about 110 blocks each, for every model. At most 4 chunks run, all at once, because the 600 s request limit covers the whole run; larger documents get bigger chunks. Chunks are contiguous slices of the extraction (context blocks included) and are merged before the block check. On a 438-block document Claude Opus 5.5 took 179 s as 4 chunks vs 437 s in one call (about 60% more tokens, since each chunk repeats the glossary and statutes). Smaller documents are one call.

Every translation is checked for completeness: if any translatable block is missing from the model's JSON, that model's run is marked `failed` ("Incomplete translation: N of M blocks returned …") and no doc is created.

Config problems (missing env var on Cloud Run, missing columns, no data rows) stop the run and log a structured **ERROR** with `input_problem: "model_config"` and a message starting `Translation input problem (model_config):`. Missing columns are listed in `missing_columns`, with the headers found in `found_headers`.

## LLM backends (Vertex AI migration in progress)

`callLlm` in `llm.js` can reach each provider two ways:

- **Vertex AI** — authenticates as the Cloud Run service account (`roles/aiplatform.user`); no API keys. Claude uses `AnthropicVertex` from `@anthropic-ai/vertex-sdk`; Gemini uses `@google/genai` with `vertexai: true`.
- **Direct** — the Anthropic API and Gemini Developer API, using `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`.

| Env var | Default | Meaning |
|---|---|---|
| `LLM_BACKEND` | `vertex-first` | `vertex-first` (fall back to direct), `vertex-only`, or `direct-only` |
| `VERTEX_PROJECT_ID` | — | GCP project for Vertex calls. If unset, `vertex-first` goes straight to direct |
| `VERTEX_LOCATION` | `us` | Vertex location (`us`, `global`, or a region) |

With `vertex-first`, a Vertex failure falls back to direct **only** for errors raised before generation: 401/403 (auth), 404 (model not enabled or not offered in the location), 429 (quota), missing default credentials, or missing `VERTEX_PROJECT_ID`. Timeouts, 5xx, and invalid output are raised as-is. Every successful call logs `llm_backend` (`vertex` / `direct`) and, after a fallback, `llm_fallback_reason` in the structured log entry. Tests: `cloud-run/tests/test_llm_backends.js`.

Model IDs in the Model Config sheet are the same for both backends.

## Dependencies

- **@anthropic-ai/sdk** / **@anthropic-ai/vertex-sdk** / **@google/genai** — LLM provider SDKs (the Vertex SDK adds Claude-on-Vertex auth)
- **googleapis** — Google Drive, Docs, Sheets APIs
- **@google-cloud/storage** — Cloud Storage access
- **http-status-codes** — standard HTTP status constants
