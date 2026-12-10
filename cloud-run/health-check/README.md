# health-check

Daily check that everything the pipeline depends on exists and looks the way the code expects. Posts one message to an ops Google Chat space: each problem with what to do about it, or an all-clear. Not part of the translation pipeline; nothing calls it except Cloud Scheduler.

## What it checks

It reads each pipeline service's **live settings** from Cloud Run, so it checks what's actually deployed (no separate list of IDs to keep in sync). Every check runs over a list of resources (all prompt docs, all glossaries), so new prompts or glossaries are picked up from the services' settings without code changes.

| Check | Problem when |
|---|---|
| Services | A service is missing, its latest deploy never became ready, traffic isn't all on the latest revision, a required env var is unset, or services that share a sheet point at different ones |
| Prompt and rubric docs | Any `*_PROMPT_DOC_ID*` / `*_RUBRIC_DOC_ID` doc can't be opened, or has no text. Prompts are read the way Translate reads them (paragraphs only); the rubric includes tables |
| Glossary | The tab (`GLOSSARY_SHEET_TAB`, default `FAMLI Spanish Glossary`) can't be read, is missing a column Translate uses, or has no entries |
| Model Config | The `Config` tab can't be read, is missing role/provider/model/active, or a service's role has no row with active = YES |
| Settings | The Model Config sheet's `Settings` tab is missing, lacks `setting` / `value` columns, has a value that isn't a whole number above 0, leaves a setting unset (the default is used), or has a green limit at or above its yellow one |
| Processing Log | The `ProcessingLog` header row differs from the Orchestrator's, or files submitted in the last 24 hours have a blank Submitted By |
| Routing sheet | Only when `ROUTING_SHEET_ID` is set. The `Routing (admin)` tab can't be read or is missing a required column (the Orchestrator fails every run); a row is **stopped** (its files wait: broken Input, an input folder shared by two active rows, an unsupported language); a row **falls back** to a default for something (its files are translated, but not as set up); or a linked folder, prompt, rubric or glossary tab can't be opened (glossary tabs also need the glossary's columns). Read with the Orchestrator's own rules: `routing.js` here is an identical copy of `apps-script/orchestrator/routing.js` (a test fails if they differ) |
| Orchestrator queue | A file the Orchestrator gave up on in the last 24 hours (`extract-gave-up` / `pl-eval-gave-up`, with the last error), or a **backlog** in the input folders (`INPUT_FOLDER_ID` plus every routing row's input folder, stopped rows included): more than 30 files not yet sent to Extract or Plain Language Eval, or the oldest waiting over an hour (measured from when it was created in Drive). Also a problem if the input folder settings below are unset or a folder can't be read |
| Refinement log | Reviewed / ModelFlagged / OtherChanges is missing or its header row differs from Capture Feedback's |
| Eval results | The `EvalQuality` header row differs from Eval Quality's (a missing tab or empty row is fine: the service creates them) |
| Drive folders | Any `DRIVE_*_FOLDER_ID` folder can't be opened, is in the trash, or isn't a folder; or the service account can't add files to one the pipeline writes to (`*_INPUT_*` folders only need to be readable) |
| Statutes | `STATUTES_GCS_BUCKET` / `STATUTES_GCS_PREFIX` can't be listed or has no `.txt`/`.md` files |
| Extract → Translate hand-off | The `PUBSUB_TOPIC_EXTRACTION_COMPLETE` topic is missing, has no subscription, or a subscription's ack deadline is under 600s. A subscription has no retry policy or no dead-letter policy, nothing subscribes to its dead-letter topic, or **messages are waiting there** (translations that failed every attempt; the message names up to 10 files). It peeks without removing them, so they're reported every day until someone clears them |
| Logged problems | Any `input_problem` entry, "Chat webhook" error, or Extract / Plain Language Eval failure (structured entries with `status` `failed`, or `pl-eval-failed` for Plain Language Eval, grouped by service with the latest file and error) from the pipeline's services (not other services in the project) in the last 24 hours |

The expected headers, tabs and roles are copies of the owning services' rules (`rules.js`); `cloud-run/tests/test_health_check_rules.js` fails if a copy drifts. The "what to do" text for each problem is in `runbook.js`.

## Settings

| Env var | |
|---|---|
| `HEALTH_CHECK_CHAT_WEBHOOK_URL` | Incoming webhook for the **ops** Chat space (not the translators' space). Store in Secret Manager |
| `HEALTH_CHECK_REGION` | Region of the pipeline's Cloud Run services |
| `HEALTH_CHECK_ENVIRONMENT` | Name shown in the message, e.g. `USDR` or `Maryland` |
| `GOOGLE_CLOUD_PROJECT` | Optional; defaults to the project it runs in |
| `INPUT_FOLDER_ID` | The Orchestrator's input folder, for the backlog check. A copy of the Orchestrator's Script Property of the same name (the health check can't read Script Properties), so **change both together**. The Orchestrator's `testConfig` (in `test-helpers.js`) prints its values |
| `ROUTING_SHEET_ID` | Optional. The Orchestrator's routing sheet, for the Routing sheet check and the routed folders' backlog. Also a copy of the Orchestrator's Script Property, so **change both together**; unset means routing off (nothing checked). The service account needs view access to the sheet |

Runs as the **pipeline service account**, so "the check can read it" means "the pipeline can read it". Besides the Drive/Sheets/Docs sharing and statutes bucket access it already has, that account needs three read-only project roles, plus one subscription role:

| Role | For |
|---|---|
| Cloud Run Viewer (`roles/run.viewer`) | Reading the services' settings and traffic |
| Pub/Sub Viewer (`roles/pubsub.viewer`) | The topic and subscription check |
| Logs Viewer (`roles/logging.viewer`) | The logged-problems check |
| Pub/Sub Subscriber (`roles/pubsub.subscriber`) on the **dead-letter subscription only** (e.g. `translate-deadletter-hold`) | Seeing which translations were dead-lettered. Reading a message requires pulling it; the check hands each one straight back, so nothing is removed |

## Testing

- **Unit tests:** `cd cloud-run && npm test` (mocked Google APIs; `tests/test_health_check.js`, `tests/test_health_check_rules.js` and `tests/test_health_check_routing.js`).
- **Against real resources:** deploy, then trigger a run instead of waiting for the schedule:
  `gcloud scheduler jobs run health-check-daily --location=<region> --project=<project-id>`.
  The result posts to the ops space, and the service's logs show one line per check.

`run-local.js` can run the checks from a laptop and print the message instead of posting it, but it needs credentials for the pipeline service account. In USDR, `gcloud auth application-default login` is blocked by the Workspace admin, so test by deploying.

## Deploy

```sh
cd cloud-run/health-check
gcloud run deploy health-check --source=. --region=<region> --project=<project-id> --max-instances=1 \
  --service-account=<pipeline SA email> --no-allow-unauthenticated \
  --update-env-vars=HEALTH_CHECK_REGION=<region>,HEALTH_CHECK_ENVIRONMENT=<name>,INPUT_FOLDER_ID=<input folder ID>,ROUTING_SHEET_ID=<routing sheet ID, if routing is on> \
  --update-secrets=HEALTH_CHECK_CHAT_WEBHOOK_URL=<secret name>:latest
```

Then schedule it daily (Cloud Scheduler calls it with an identity token from a service account that has `roles/run.invoker` on health-check):

```sh
gcloud scheduler jobs create http health-check-daily --location=<region> --project=<project-id> \
  --schedule="0 8 * * *" --time-zone=America/New_York \
  --uri=<health-check URL> --http-method=POST \
  --oidc-service-account-email=<invoker SA email>
```

A failed run (checks crashed or the Chat post failed) responds 500, which Cloud Scheduler records as a failed attempt; it also tries to post the failure to Chat.
