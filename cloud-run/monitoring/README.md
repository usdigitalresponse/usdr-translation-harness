# Cloud Monitoring Dashboards

Infrastructure-as-code for the translation pipeline's Cloud Monitoring dashboards and log-based metrics.

## Dashboards

- **Translation Pipeline - Overview** (`dashboard-pipeline-overview.json`) — Request count, latency (p50/p95), error rates, container instances, and memory utilization across all three Cloud Run functions. Also includes log-based charts for pipeline stage executions by status and translations by provider/model.

- **Translation Quality - Reviewer Feedback** (`dashboard-translation-quality.json`) — Acceptance rate, normalized word edit distance, terminology decisions per review, and time-to-approve. Uses MQL queries to extract percentiles and means from distribution-valued log-based metrics.

## Log-based metrics

Defined in `log-based-metrics/`. These extract structured fields from Cloud Run stdout logs (JSON payloads emitted by each function's `logStructured` call).

| Metric | Type | Source field |
|---|---|---|
| `pipeline_stage_status` | Counter (with labels) | `jsonPayload.pipeline_stage`, `.status`, `.provider`, `.model` |
| `capture_feedback_acceptance_rate` | Distribution (labels: provider, model, size_category, document_fit) | `jsonPayload.acceptanceRate` |
| `capture_feedback_word_edit_distance` | Distribution (labels: provider, model, size_category, document_fit) | `jsonPayload.normalizedWordEditDistance` |
| `capture_feedback_terminology_decisions` | Distribution | `jsonPayload.terminologyDecisions` |
| `capture_feedback_time_to_approve` | Distribution | `jsonPayload.timeToApproveSeconds` |
| `extract_duration_ms` | Distribution | `jsonPayload.duration_ms` (extract stage) |
| `translate_duration_ms` | Distribution | `jsonPayload.duration_ms` (translate stage) |
| `pipeline_runs_per_file` | Counter (label: source_file_id) | Runs with `jsonPayload.sourceFileId` from extract, translate, translate_doc and plain-language-eval; for the repeated-work alert |

Log-based metrics only capture data from the moment they are created. They do not backfill historical logs.

## Deploying

Replace `$PROJECT` with your GCP project ID.

### Create log-based metrics

```bash
for f in log-based-metrics/*.json; do
  name=$(python3 -c "import json; print(json.load(open('$f'))['name'])")
  gcloud logging metrics create "$name" \
    --project="$PROJECT" \
    --config-from-file="$f"
done
```

### Update an existing log-based metric

After changing a metric file (for example, adding a label), update it in place. Labels can be added to an existing metric but not removed or changed, and a new label is only filled in for logs written after the update.

```bash
f=log-based-metrics/capture-feedback-acceptance-rate.json
gcloud logging metrics update "$(python3 -c "import json; print(json.load(open('$f'))['name'])")" \
  --project="$PROJECT" \
  --config-from-file="$f"
```

### Create dashboards

```bash
gcloud monitoring dashboards create \
  --project="$PROJECT" \
  --config-from-file=dashboard-pipeline-overview.json

gcloud monitoring dashboards create \
  --project="$PROJECT" \
  --config-from-file=dashboard-translation-quality.json
```

## Alerts

Three alert policies (`alert-policies/`) email someone within the hour when something goes wrong, instead of waiting for the next daily health check:

| Policy | Fires when | Usually means |
|---|---|---|
| Same file processed repeatedly | One file has more than 10 runs in an hour (`pipeline_runs_per_file`; a normal file is about 4 per active translation model) | Work repeating in a loop: billed model calls |
| Burst of Translate errors | More than 10 Translate 5xx responses in an hour (normal: none) | Pub/Sub redelivering failed translations: a provider outage, quota, timeouts or memory |
| Repeated failures | More than 5 recorded failures in an hour (`pipeline_stage_status` with status `failed`, `pl-eval-failed` or `doc-failed`), or more than 5 server errors from Extract, Plain Language Eval, Eval Quality or Capture Feedback | Something is down: a model or quota outage, memory crashes, a broken setting |

Each policy's email explains what it means and what to check. Thresholds are in the policy files.

### Set up or update

```bash
cd cloud-run/monitoring
python3 setup_alerts.py "$PROJECT" someone@example.org [another@example.org ...]
```

It first prints the gcloud account and project it will use and asks you to confirm. It then creates or updates the two log-based metrics the alerts use, an email notification channel per address, and the three policies (matched by display name, so re-running updates them rather than adding copies). To add or remove a recipient, re-run it with the full list of addresses: the list replaces the previous one. It calls the Cloud Monitoring REST API with your gcloud login, so it needs no gcloud alpha/beta components; the token is never printed. Run it in your own terminal, not through an AI coding assistant: like any gcloud command, it acts with your login. Log-based metrics only count logs written after they're created, so the repeated-work alert starts from then.

Email is used because Cloud Monitoring can't post to a Chat incoming webhook (it sends its own JSON format). Its built-in Google Chat channel needs the "Google Cloud Monitoring" Chat app, which is in Preview and, in an organization, must first be allowed by a Workspace admin.

## Gotchas

- **Distribution metrics + Cloud Monitoring filter API**: The filter-based aggregation API cannot extract scalar values (mean, percentile) from distribution-valued log-based metrics. Use MQL (`timeSeriesQueryLanguage`) instead.
- **Dashboard display names**: Avoid em dashes or other non-ASCII characters in `displayName` — they can cause intermittent Console UI loading failures.
- **Rapid create/delete churn**: The Console UI caches dashboard IDs aggressively. After deleting and recreating dashboards, use direct URLs (`/monitoring/dashboards/builder/<id>?project=<project>`) rather than the sidebar list.
