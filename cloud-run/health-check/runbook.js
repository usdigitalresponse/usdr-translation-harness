// What to do about each kind of problem, shown under it in the Chat alert.
// Kept in one table, keyed by problem code, so it can later move to a Google
// Doc the team edits (phase 2) without touching the checks.

const WHAT_TO_DO = {
  // Services
  settings_unreadable:
    "Give the health check's service account the Cloud Run Viewer role (roles/run.viewer) in this project.",
  service_missing:
    "Deploy the service, or remove it from the health check's service list if it was retired on purpose.",
  service_not_ready:
    "The latest deploy didn't start. Open the service in Cloud Run, check the failed revision's logs, fix and redeploy.",
  traffic_not_latest:
    "Send traffic to the latest revision: gcloud run services update-traffic <service> --to-latest.",
  env_var_missing:
    "Set it on the service with gcloud run services update <service> --update-env-vars (never --set-env-vars, which wipes the others).",
  setting_mismatch:
    "Services that share this resource should point at the same ID. Update the odd one out with --update-env-vars.",

  // Prompt and rubric docs
  doc_unreadable:
    "Share the doc with the pipeline service account (Viewer), or fix the doc ID in the service's settings if it was moved or deleted.",
  doc_empty:
    "The doc has no text. Restore its content (File > Version history) before the next file is processed.",

  // Glossary
  glossary_unreadable:
    "Check the glossary sheet is shared with the service account and the tab name matches GLOSSARY_SHEET_TAB (default 'FAMLI Spanish Glossary').",
  glossary_missing_columns:
    "Restore the missing column headers in row 1. Until then, translations run without those glossary fields.",
  glossary_empty:
    "The glossary tab has no entries, so translations run with no glossary. Restore the rows (File > Version history).",

  // Model Config
  model_config_unreadable:
    "Share the Model Config sheet with the service account, or rename the tab back to 'Config' if it was renamed.",
  model_config_missing_columns:
    "Restore the role / provider / model / active headers in row 1 of the Config tab. Services fail until they're back.",
  model_config_no_active_model:
    "Set active = YES on at least one row for this role in the Config tab. The service can't run without one.",

  // Settings tab (Model Config sheet)
  settings_unreadable:
    "Add a 'Settings' tab to the Model Config sheet with 'setting' and 'value' columns (one row per limit). Until then, the services use the default limits.",
  settings_missing_columns:
    "Row 1 of the Settings tab must have 'setting' and 'value' headers. Until then, the services use the default limits.",
  settings_invalid:
    "Fix these values in the Settings tab: whole numbers above 0. Until then, the services use the default for each.",
  settings_missing:
    "Add rows for these settings in the Settings tab if you want a different value; otherwise the defaults shown are used.",
  settings_order:
    "Each green limit has to be below its yellow limit (e.g. green_max_pages below yellow_max_pages). Fix the Settings tab.",

  // Processing Log
  processing_log_unreadable:
    "Share the Processing Log sheet with the service account, or rename the tab back to 'ProcessingLog' if it was renamed.",
  processing_log_headers:
    "Restore row 1 to the expected headers. The Orchestrator stops processing files until they match.",
  orchestrator_gave_up:
    "Check the failed rows' errors for this file. Once the cause is fixed (e.g. the service is back up), upload the file again: a new copy gets a new file ID and 3 fresh attempts.",
  input_folders_not_set:
    "Set INPUT_FOLDER_ID on the health-check service with --update-env-vars, copied from the Orchestrator's Script Properties.",
  // Routing sheet
  routing_sheet_unreadable:
    "Share the routing sheet with the pipeline service account (Viewer), check ROUTING_SHEET_ID on the health check matches the Orchestrator's, and that the 'Routing (admin)' tab exists. While the Orchestrator can't read it, every run fails and no files are sent.",
  routing_sheet_columns:
    "Restore the missing column headers in row 1 of 'Routing (admin)'. Until then every Orchestrator run fails and no files are sent.",
  routing_row_stopped:
    "Fix the row in 'Routing (admin)' (a working Input folder link, an input folder no other active row uses, Language Spanish). Waiting files are sent automatically on the next run after the fix.",
  routing_row_fallback:
    "Fix the named cells in 'Routing (admin)' (a link of the right kind, or N/A for no glossary; Statutes YES or NO). Until then those files use the default prompt, glossary, rubric or output folder.",
  routing_link_unreadable:
    "Share the named folder, doc or glossary with the pipeline service account, or fix the link (and Glossary Tabs) in 'Routing (admin)'. The services fall back to the defaults for anything they can't open.",
  input_folder_unreadable:
    "Check the folder ID matches the Orchestrator's Script Properties and the folder is shared with the pipeline service account.",
  queue_backlog:
    "Many files are waiting. Check the Orchestrator's Executions for failed or skipped runs ('still in progress; skipping'), and that its 5-minute trigger exists. It sends at most 10 files per run.",
  queue_stuck:
    "A file has waited over an hour. Check the Orchestrator's Executions for errors and that its 5-minute trigger is still installed (Triggers page). A file moved in from elsewhere can look older than it is.",
  processing_log_blank_submitter:
    "The Orchestrator couldn't read who submitted these files. Check its Executions log for 'Could not get lastModifyingUser'.",

  // Refinement log
  refinement_log_unreadable:
    "Check the refinement log sheet is shared with the service account and has tabs Reviewed, ModelFlagged and OtherChanges.",
  refinement_log_headers:
    "Restore row 1 of this tab to the expected headers. Until then, reviewer decisions for this tab aren't recorded.",

  // Eval results sheet
  eval_results_unreadable:
    "Check the eval results sheet is shared with the service account (Editor), or fix EVAL_QUALITY_RESULTS_SHEET_ID.",
  eval_results_headers:
    "Restore row 1 of the EvalQuality tab to the expected headers. Rows are written by position, so new results land in the wrong columns.",

  // Drive folders
  drive_folder_unreadable:
    "Share the folder (or its Shared Drive) with the pipeline service account as Content manager, or fix the folder ID setting.",
  drive_folder_not_folder:
    "The setting points at a file, not a folder. Copy the folder's ID from its URL into the setting.",
  drive_folder_trashed:
    "Restore the folder from the trash (Drive > Trash), or point the setting at a new folder.",
  drive_folder_read_only:
    "Give the pipeline service account Content manager (or Editor) on the folder or its Shared Drive.",

  // Statutes
  statutes_unreadable:
    "Check STATUTES_GCS_BUCKET is right and the service account has Storage Object Viewer on the bucket.",
  statutes_empty:
    "Upload the statute files, or fix STATUTES_GCS_PREFIX. Until then, translations run without statutes.",

  // Extract -> Translate hand-off
  pubsub_topic_missing:
    "Recreate the topic (setup guide 4), or fix PUBSUB_TOPIC_EXTRACTION_COMPLETE on extract. Until then, no file gets translated.",
  pubsub_no_subscription:
    "Recreate the Eventarc trigger from the topic to Translate (setup guide 5). Until then, no file gets translated.",
  pubsub_ack_deadline_short:
    "Set the subscription's ack deadline to 600s: gcloud pubsub subscriptions update <subscription> --ack-deadline=600.",
  pubsub_no_dead_letter:
    "Add a dead-letter policy and retry backoff (setup guide 5, 'Add a dead-letter policy'). Until then, a document Translate can't finish is retried, and billed, until the message expires.",
  pubsub_no_retry_backoff:
    "Add a retry policy (10s to 600s) to the subscription (setup guide 5, 'Add a dead-letter policy'). Until then, failed translations are retried immediately.",
  pubsub_dead_letter_unwatched:
    "Create a subscription on the dead-letter topic (e.g. translate-deadletter-hold, 7-day retention) so failed messages are kept. Until then they're dropped.",
  pubsub_dead_letter_unreadable:
    "Give the pipeline service account Pub/Sub Subscriber on the dead-letter subscription, so the health check can see failed translations.",
  pubsub_dead_lettered:
    "Translate gave up on these files after every retry. Check translate's logs for each file (timeout, incomplete translation, invalid JSON). After handling them, clear the list: gcloud pubsub subscriptions seek <dead-letter subscription> --time=$(date -u +%FT%TZ).",

  // Problems the services logged
  logged_input_problem:
    "A service reported a problem with one of its inputs. Search Logs Explorer for jsonPayload.input_problem in the last day for details.",
  logged_chat_webhook_error:
    "The service couldn't post to the translators' Chat space (or has no webhook set). Check its GOOGLE_CHAT_WEBHOOK_URL and the space's webhook settings.",
  logged_stage_failures:
    "These files weren't processed and won't be retried. Check the error (also in the Processing Log row); after fixing the cause, upload the file again. Extract failures were also posted to the translators' space.",

  // The check itself
  check_crashed:
    "The health check hit an unexpected error. See the health-check service logs in Cloud Run.",
};

const FALLBACK = "See the health-check service logs for details.";

/**
 * @param {string} code - Problem code from a check result
 * @returns {string} What an operator should do about it
 */
function whatToDo(code) {
  return WHAT_TO_DO[code] || FALLBACK;
}

module.exports = { whatToDo, WHAT_TO_DO };
