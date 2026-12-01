"""Config, prompt, translation, and result I/O for the quality eval function.

Module names in this package are prefixed with `quality_` so they stay
distinct from the identically-purposed modules in other function directories
(e.g. `extract/loaders.py`), which pytest places on the same flat `pythonpath`.
"""

import csv
import io
import json
import logging
import os
import re
from http import HTTPStatus
from pathlib import Path

from dotenv import load_dotenv
import google.auth
from google.auth import exceptions as google_auth_exceptions
import httplib2
from googleapiclient.discovery import build
from googleapiclient.http import MediaIoBaseUpload

load_dotenv(Path(__file__).resolve().parent.parent.parent.parent / ".env")

FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"
# The whole Config tab: columns are matched by header name, so their order
# (and any added columns) doesn't matter
MODEL_CONFIG_SHEET_RANGE = "Config"
ACTIVE_YES = "YES"
# Columns every service needs to pick its models; a missing one means no model
# matches, or a model is called with a blank name or provider
REQUIRED_CONFIG_COLUMNS = ("role", "provider", "model", "active")

# Every input problem shares this message prefix and the input_problem field,
# so one log-based alert can catch them all. No pipeline_stage field: the
# pipeline_stage_status metric counts every entry that has one as a stage run.
INPUT_PROBLEM_PREFIX = "Quality eval input problem"
INPUT_MODEL_CONFIG = "model_config"
INPUT_SETTINGS = "settings"

# The Settings tab of the Model Config sheet (admin-adjustable limits). A
# missing tab or a missing / invalid value falls back to the default, logged as
# an input problem: a settings problem never stops an evaluation. Same tab and
# rules as extract/loaders.py and translate/loaders.js.
SETTINGS_SHEET_RANGE = "Settings"
SETTING_NAME_COLUMN = "setting"
SETTING_VALUE_COLUMN = "value"
SETTING_DEFAULTS = {
    "green_max_pages": 2,
    "yellow_max_pages": 5,
    "green_max_blocks": 120,
    "yellow_max_blocks": 200,
    "words_per_page": 500,
    "eval_rerun_limit": 100,
}

EVAL_RESULTS_SHEET_NAME = "EvalQuality"
EVAL_RESULTS_SHEET_RANGE = f"{EVAL_RESULTS_SHEET_NAME}!A:L"
EVAL_RESULTS_HEADER_RANGE = f"{EVAL_RESULTS_SHEET_NAME}!A1:L1"

# Column order must match build_result_row() in main.py.
EVAL_RESULTS_HEADERS = [
    "Timestamp",
    # Add-on runs (almost all) record the output Google Doc's ID here; runs
    # started with a translationJsonUrl record the translation JSON's ID.
    "Document ID",
    "Provider",
    "Model",
    "Weighted Overall",
    "Priority",
    "Accuracy & Relevance",
    "Clarity & Simplicity",
    "Cultural Sensitivity",
    "Active Voice & Tone",
    "Consistency & Style",
    "Result File ID",
]

# https://developers.google.com/docs/api/reference/rest
DOCS_API_VERSION = "v1"
# https://developers.google.com/sheets/api/reference/rest
SHEETS_API_VERSION = "v4"
# https://developers.google.com/drive/api/reference/rest/v3
DRIVE_API_VERSION = "v3"

# Drive links come in a few shapes: /file/d/<id>/view, /d/<id>/edit, ?id=<id>.
# Anything else is treated as a bare file ID.
DRIVE_ID_PATTERNS = (
    re.compile(r"/d/([a-zA-Z0-9_-]+)"),
    re.compile(r"[?&]id=([a-zA-Z0-9_-]+)"),
)

logger = logging.getLogger(__name__)


def parse_drive_file_id(url_or_id):
    """Accept a Drive URL or a bare file ID and return the file ID."""
    if not url_or_id:
        raise ValueError("No Drive URL or file ID provided")

    if "/" not in url_or_id and "?" not in url_or_id:
        return url_or_id

    for pattern in DRIVE_ID_PATTERNS:
        match = pattern.search(url_or_id)
        if match:
            return match.group(1)

    segments = [s for s in url_or_id.split("?")[0].split("/") if s]
    if not segments:
        raise ValueError(f"Could not parse a Drive file ID from: {url_or_id}")
    return segments[-1]


def load_doc(env_var, local_path_env_var=None):
    """Load a Google Doc's text, or a local file when local_path_env_var is set.

    The local override lets the function run end-to-end without Google
    credentials, the same way LOCAL_TRANSLATION_JSON_PATH skips the Drive fetch.
    """
    if local_path_env_var:
        local_path = os.environ.get(local_path_env_var)
        if local_path:
            path = Path(local_path)
            if not path.exists():
                raise FileNotFoundError(f"{local_path_env_var} not found: {local_path}")
            logger.info("Loading doc from local path: %s", local_path)
            return path.read_text(encoding="utf-8")

    doc_id = os.environ.get(env_var)
    if not doc_id:
        raise ValueError(f"{env_var} not set in .env")
    return load_doc_by_id(doc_id)


def load_doc_by_id(doc_id):
    """Text of a Google Doc's first tab (e.g. a routing row's rubric)."""
    credentials, _ = google.auth.default()
    service = build("docs", DOCS_API_VERSION, credentials=credentials)
    doc = service.documents().get(documentId=doc_id).execute()
    return _extract_structural_text(doc.get("body", {}).get("content", []))


# The Drive property Translate sets on each review doc: its translation JSON's
# file ID (translate/doc-writer.js DOC_PROPERTY_KEY)
REVIEW_DOC_PROPERTY = "usdr_translation_review"


def route_for_document(document_id):
    """The routing-sheet row a review doc was translated with (the "route" in
    its translation JSON, found via the doc's REVIEW_DOC_PROPERTY), or None if
    the doc has no such property or its translation had no route. Raises on a
    Drive error (the caller decides what to do)."""
    credentials, _ = google.auth.default()
    service = build("drive", DRIVE_API_VERSION, credentials=credentials)
    meta = service.files().get(fileId=document_id, fields="properties", supportsAllDrives=True).execute()
    translation_file_id = (meta.get("properties") or {}).get(REVIEW_DOC_PROPERTY)
    if not translation_file_id:
        return None
    return load_translation_json(translation_file_id, service=service).get("route")


# Google API answers worth trying again (the eval fails; the reviewer reruns it)
TEMPORARY_HTTP_STATUSES = {
    HTTPStatus.TOO_MANY_REQUESTS, HTTPStatus.INTERNAL_SERVER_ERROR, HTTPStatus.BAD_GATEWAY,
    HTTPStatus.SERVICE_UNAVAILABLE, HTTPStatus.GATEWAY_TIMEOUT,
}
# Google APIs also report rate limits as 403 with one of these reasons
RATE_LIMIT_REASONS = {"rateLimitExceeded", "userRateLimitExceeded"}
# Network, DNS, TLS and token-fetch failures (outside OSError for httplib2 and google-auth)
TEMPORARY_ERROR_CLASSES = (OSError, httplib2.HttpLib2Error, google_auth_exceptions.TransportError)


def is_temporary_error(err):
    """Whether a Google API (or network) failure is temporary, rather than a
    missing or unshared file that would fail the same way every time. Same
    rules as Extract's failure_reasons.is_temporary_error."""
    status = getattr(err, "status_code", None)
    if status in TEMPORARY_HTTP_STATUSES:
        return True
    details = getattr(err, "error_details", None)
    reasons = {d.get("reason") for d in details if isinstance(d, dict)} if isinstance(details, list) else set()
    if status == HTTPStatus.FORBIDDEN and reasons & RATE_LIMIT_REASONS:
        return True
    return isinstance(err, TEMPORARY_ERROR_CLASSES)


def _extract_structural_text(elements):
    """Concatenate text from a Docs API structural-element list.

    Handles paragraphs and tables (recursing into cells), so rubric scales and
    other content authored in tables aren't silently dropped.
    """
    text = ""
    for element in elements:
        paragraph = element.get("paragraph")
        if paragraph:
            for run in paragraph.get("elements", []):
                text_run = run.get("textRun")
                if text_run:
                    text += text_run["content"]
            continue
        table = element.get("table")
        if table:
            for row in table.get("tableRows", []):
                for cell in row.get("tableCells", []):
                    text += _extract_structural_text(cell.get("content", []))
    return text


def log_input_problem(input_name, detail, **fields):
    """Log a problem with an input the pipeline depends on as a structured ERROR."""
    entry = {
        "severity": "ERROR",
        "message": f"{INPUT_PROBLEM_PREFIX} ({input_name}): {detail}",
        "input_problem": input_name,
        **fields,
    }
    print(json.dumps(entry), flush=True)


def _config_problem(detail, **fields):
    """Log a Model Config problem and return a ValueError for the caller to raise.
    Config problems stop the run (there's no model to call)."""
    log_input_problem(INPUT_MODEL_CONFIG, detail, **fields)
    return ValueError(f"Model Config problem: {detail}")


def _load_config_from_sheet(sheet_id):
    credentials, _ = google.auth.default()
    service = build("sheets", SHEETS_API_VERSION, credentials=credentials)
    result = (
        service.spreadsheets()
        .values()
        .get(spreadsheetId=sheet_id, range=MODEL_CONFIG_SHEET_RANGE)
        .execute()
    )
    rows = result.get("values", [])
    found_headers = [h.strip() for h in rows[0]] if rows else []
    missing_columns = [
        c for c in REQUIRED_CONFIG_COLUMNS if c not in [h.lower() for h in found_headers]
    ]
    if missing_columns:
        raise _config_problem(
            f"the {MODEL_CONFIG_SHEET_RANGE} tab is missing expected columns: "
            f"{', '.join(missing_columns)}. Row 1 must be the header row, with these exact column names.",
            missing_columns=missing_columns,
            found_headers=found_headers,
        )
    if len(rows) < 2:
        raise _config_problem(f"the {MODEL_CONFIG_SHEET_RANGE} tab has no data rows")

    headers = [h.strip().lower() for h in rows[0]]
    models = []
    for row in rows[1:]:
        entry = {}
        for i, header in enumerate(headers):
            value = row[i].strip() if i < len(row) else ""
            if header == "active":
                value = value.upper() == ACTIVE_YES
            elif header == "provider":
                value = value.lower()
            entry[header] = value
        models.append(entry)

    logger.info("Loaded %d model entries from config sheet", len(models))
    return {"models": models}


def _load_config_from_fixture():
    return json.loads((FIXTURES_DIR / "config.json").read_text(encoding="utf-8"))


def _settings_from_rows(rows):
    """Settings from the tab's rows (row 1 = headers), defaults where missing or invalid."""
    settings = dict(SETTING_DEFAULTS)
    headers = [h.strip().lower() for h in rows[0]] if rows else []
    if SETTING_NAME_COLUMN not in headers or SETTING_VALUE_COLUMN not in headers:
        log_input_problem(INPUT_SETTINGS, f"the {SETTINGS_SHEET_RANGE} tab needs '{SETTING_NAME_COLUMN}' and "
                          f"'{SETTING_VALUE_COLUMN}' columns in row 1; using the defaults", found_headers=headers)
        return settings
    name_col, value_col = headers.index(SETTING_NAME_COLUMN), headers.index(SETTING_VALUE_COLUMN)
    for row in rows[1:]:
        name = row[name_col].strip().lower() if name_col < len(row) else ""
        if name not in SETTING_DEFAULTS:
            continue
        raw = row[value_col].strip() if value_col < len(row) else ""
        try:
            value = int(raw)
        except ValueError:
            value = 0
        if value > 0:
            settings[name] = value
        else:
            log_input_problem(INPUT_SETTINGS, f"{name} = {raw!r} isn't a positive whole number; using the "
                              f"default, {SETTING_DEFAULTS[name]}", setting=name)
    return settings


def load_settings():
    """The Settings tab as {setting: int}, defaults for anything missing or
    invalid. Never raises. Without a Model Config sheet, the defaults."""
    sheet_id = os.environ.get("MODEL_CONFIG_SHEET_ID")
    if not sheet_id:
        return dict(SETTING_DEFAULTS)
    try:
        credentials, _ = google.auth.default()
        service = build("sheets", SHEETS_API_VERSION, credentials=credentials)
        rows = service.spreadsheets().values().get(
            spreadsheetId=sheet_id, range=SETTINGS_SHEET_RANGE).execute().get("values", [])
    except Exception as e:
        log_input_problem(INPUT_SETTINGS, f"couldn't read the {SETTINGS_SHEET_RANGE} tab ({e}); using the defaults")
        return dict(SETTING_DEFAULTS)
    return _settings_from_rows(rows)


def load_config():
    """Load model config from the Model Config sheet, or the local fixture.

    The fixture is for local development only: on Cloud Run (K_SERVICE is set)
    a missing MODEL_CONFIG_SHEET_ID is an error, so a deploy that loses its env
    vars can't quietly run on test models.

    Raises:
        ValueError: the sheet ID is missing on Cloud Run, or the Config tab has
            no data rows or is missing a required column.
    """
    sheet_id = os.environ.get("MODEL_CONFIG_SHEET_ID")
    if sheet_id:
        return _load_config_from_sheet(sheet_id)
    if os.environ.get("K_SERVICE"):
        raise _config_problem(
            "MODEL_CONFIG_SHEET_ID is not set. Restore the env var on this service "
            "(use --update-env-vars, not --set-env-vars)."
        )
    return _load_config_from_fixture()


def load_translation_json(file_id, service=None):
    """Fetch translation JSON from Drive, or from a local path for dev. service:
    a Drive client to reuse (each new googleapiclient client adds memory)."""
    local_path = os.environ.get("LOCAL_TRANSLATION_JSON_PATH")
    if local_path:
        path = Path(local_path)
        if not path.exists():
            raise FileNotFoundError(f"LOCAL_TRANSLATION_JSON_PATH not found: {local_path}")
        logger.info("Loading translation JSON from local path: %s", local_path)
        return json.loads(path.read_text(encoding="utf-8"))

    logger.info("Fetching translation JSON from Drive: %s", file_id)
    if service is None:
        credentials, _ = google.auth.default()
        service = build("drive", DRIVE_API_VERSION, credentials=credentials)
    content = service.files().get_media(fileId=file_id, supportsAllDrives=True).execute()
    if isinstance(content, bytes):
        content = content.decode("utf-8")
    return json.loads(content)


def _write_to_drive(folder_id, filename, data, properties=None):
    credentials, _ = google.auth.default()
    service = build("drive", DRIVE_API_VERSION, credentials=credentials)
    content = data if isinstance(data, str) else json.dumps(data, indent=2, ensure_ascii=False)
    media = MediaIoBaseUpload(
        io.BytesIO(content.encode("utf-8")), mimetype="application/json"
    )
    body = {"name": filename, "parents": [folder_id]}
    if properties:
        # Public Drive properties (not appProperties) so the editor add-on — a
        # different OAuth client — can query them to find a doc's latest result.
        body["properties"] = properties
    created = service.files().create(
        body=body,
        media_body=media,
        fields="id",
        supportsAllDrives=True,
    ).execute()
    logger.info("Wrote %s to Drive folder %s (fileId: %s)", filename, folder_id, created["id"])
    return created["id"]


# Drive property the combined result is tagged with (see main.write_combined_result);
# the editor add-on's findLatestResultFileId_ queries the same one
EVAL_RESULT_DOCUMENT_PROPERTY = "documentId"
DRIVE_SEARCH_CORPORA = "allDrives"


def _drive_query_value(value):
    """Escape a value for a Drive search query string."""
    return value.replace("\\", "\\\\").replace("'", "\\'")


def find_latest_eval_result(document_id):
    """The newest saved combined result for a document, as (payload, file id),
    or None if there isn't one or results are written locally. Same Drive query
    as the editor add-on's findLatestResultFileId_."""
    if not os.environ.get("DRIVE_EVAL_RESULTS_FOLDER_ID"):
        return None
    credentials, _ = google.auth.default()
    service = build("drive", DRIVE_API_VERSION, credentials=credentials)
    query = (f"properties has {{ key='{EVAL_RESULT_DOCUMENT_PROPERTY}' and "
             f"value='{_drive_query_value(document_id)}' }} and trashed = false")
    files = service.files().list(
        q=query,
        orderBy="createdTime desc",
        pageSize=1,
        fields="files(id)",
        supportsAllDrives=True,
        includeItemsFromAllDrives=True,
        corpora=DRIVE_SEARCH_CORPORA,
    ).execute().get("files", [])
    if not files:
        return None
    content = service.files().get_media(fileId=files[0]["id"], supportsAllDrives=True).execute()
    if isinstance(content, bytes):
        content = content.decode("utf-8")
    return json.loads(content), files[0]["id"]


def _write_to_local(filename, data):
    out_dir = FIXTURES_DIR / "output"
    out_dir.mkdir(parents=True, exist_ok=True)
    content = data if isinstance(data, str) else json.dumps(data, indent=2, ensure_ascii=False)
    (out_dir / filename).write_text(content, encoding="utf-8")
    logger.info("Wrote %s to %s", filename, out_dir)


def write_eval_result(filename, data, properties=None):
    folder_id = os.environ.get("DRIVE_EVAL_RESULTS_FOLDER_ID")
    if folder_id:
        return _write_to_drive(folder_id, filename, data, properties)
    _write_to_local(filename, data)
    return None


def _ensure_results_sheet(service, sheet_id):
    """Create the results tab and header row if they aren't there yet.

    Lets the function point at an empty spreadsheet and provision itself,
    rather than requiring the tab be hand-created with the right columns.
    """
    metadata = service.spreadsheets().get(
        spreadsheetId=sheet_id, fields="sheets.properties.title"
    ).execute()
    titles = [s["properties"]["title"] for s in metadata.get("sheets", [])]

    if EVAL_RESULTS_SHEET_NAME not in titles:
        service.spreadsheets().batchUpdate(
            spreadsheetId=sheet_id,
            body={"requests": [
                {"addSheet": {"properties": {"title": EVAL_RESULTS_SHEET_NAME}}}
            ]},
        ).execute()
        logger.info("Created '%s' tab in results sheet", EVAL_RESULTS_SHEET_NAME)

    header = service.spreadsheets().values().get(
        spreadsheetId=sheet_id, range=EVAL_RESULTS_HEADER_RANGE
    ).execute().get("values", [])

    if not header:
        service.spreadsheets().values().update(
            spreadsheetId=sheet_id,
            range=EVAL_RESULTS_HEADER_RANGE,
            valueInputOption="RAW",
            body={"values": [EVAL_RESULTS_HEADERS]},
        ).execute()
        logger.info("Wrote header row to results sheet")


def _append_to_csv(path_str, row):
    """Append one row to a local CSV, writing the header if the file is new.

    Local-dev fallback for the results sheet, so evaluations can be logged
    without Google credentials — same idea as LOCAL_RUBRIC_PATH.
    """
    path = Path(path_str)
    write_header = not path.exists() or path.stat().st_size == 0
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8", newline="") as f:
        writer = csv.writer(f)
        if write_header:
            writer.writerow(EVAL_RESULTS_HEADERS)
        writer.writerow(row)
    logger.info("Appended quality eval result row to %s", path)


def append_result_row(row):
    """Append one summary row to the results sheet, or a local CSV for dev."""
    local_csv = os.environ.get("LOCAL_EVAL_RESULTS_CSV")
    if local_csv:
        _append_to_csv(local_csv, row)
        return

    sheet_id = os.environ.get("EVAL_QUALITY_RESULTS_SHEET_ID")
    if not sheet_id:
        logger.info("No EVAL_QUALITY_RESULTS_SHEET_ID set — skipping results sheet update")
        return

    credentials, _ = google.auth.default()
    service = build("sheets", SHEETS_API_VERSION, credentials=credentials)

    _ensure_results_sheet(service, sheet_id)

    service.spreadsheets().values().append(
        spreadsheetId=sheet_id,
        range=EVAL_RESULTS_SHEET_RANGE,
        valueInputOption="RAW",
        insertDataOption="INSERT_ROWS",
        body={"values": [row]},
    ).execute()
    logger.info("Appended quality eval result row to results sheet")
