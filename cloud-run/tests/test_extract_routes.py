"""Extract and routes: the Orchestrator's routing-sheet row for a file ("route").

With a route, Extract uses its extraction prompt and saves it in the extraction
JSON for Translate. If the route's prompt is missing or unreadable, it falls back
to the default (EXTRACTION_PROMPT_DOC_ID) and notes why. Without a route,
everything is as before (default prompt, no "route" key).
"""

import json
from http import HTTPStatus
from unittest.mock import patch, MagicMock

import httplib2
import pytest
from google.auth import exceptions as google_auth_exceptions
from googleapiclient.errors import HttpError

from failure_reasons import REASON_FILE_NOT_FOUND
from loaders import SETTING_DEFAULTS, load_doc, load_doc_by_id
from extract.main import (
    extract, load_extraction_prompt, run_extraction, run_pdf_extraction, run_text_extraction,
    EXTRACT_ROLE, MIME_DOCX, MIME_PDF, PROMPT_FALLBACK_FIELD, ROUTE_FIELD,
)

ROUTE = {
    "path": "Input Documents/Child Support/Spanish/Flyers",
    "program": "Child Support",
    "language": "Spanish",
    "contentType": "Flyers",
    "audience": "Default",
    "fitDescription": "Public-facing child support flyers",
    "statutes": False,
    "extractionPrompt": {"docId": "routeExtractPromptDoc0001"},
    "translationPrompt": {"docId": "routeFlyerPromptDoc000001"},
    "rubric": {"docId": "routeRubricDoc00000000001"},
    "glossary": {"sheetId": "routeGlossarySheet0000001", "tabs": ["Child Support Spanish Glossary"]},
    "inputFolderId": "routeInputFolder000000001",
    "outputFolderId": "routeOutputFolder00000001",
}
ONE_MODEL = {"models": [{"role": EXTRACT_ROLE, "provider": "anthropic", "model": "claude", "active": True}]}
BLOCKS = json.dumps({"blocks": [{"id": "b1", "role": "body", "text": "Hello", "translate": True}]})


class FakeRequest:
    def __init__(self, json_data=None):
        self._json = json_data

    def get_json(self, silent=False):
        return self._json


class TestEndpoint:
    @patch("extract.main.threading.Thread")
    def test_passes_the_route_to_the_background_run(self, mock_thread):
        body, status = extract(FakeRequest({"fileId": "f1", "fileName": "a.pdf", ROUTE_FIELD: ROUTE}))
        assert status == HTTPStatus.ACCEPTED
        assert mock_thread.call_args.kwargs["kwargs"] == {"route": ROUTE}

    @patch("extract.main.threading.Thread")
    def test_no_route_means_none(self, mock_thread):
        extract(FakeRequest({"fileId": "f1", "fileName": "a.pdf"}))
        assert mock_thread.call_args.kwargs["kwargs"] == {"route": None}

    @patch("extract.main.threading.Thread")
    def test_a_route_that_isnt_an_object_is_ignored_not_refused(self, mock_thread):
        body, status = extract(FakeRequest({"fileId": "f1", "fileName": "a.pdf", ROUTE_FIELD: "FAMLI"}))
        assert status == HTTPStatus.ACCEPTED
        assert mock_thread.call_args.kwargs["kwargs"] == {"route": None}


class TestRunExtraction:
    @patch("extract.main.run_pdf_extraction")
    def test_passes_the_route_to_the_pdf_path(self, mock_pdf):
        run_extraction("f1", "a.pdf", MIME_PDF, route=ROUTE)
        assert mock_pdf.call_args.kwargs["route"] == ROUTE

    @patch("extract.main.run_text_extraction")
    def test_passes_the_route_to_the_text_path(self, mock_text):
        run_extraction("f1", "a.docx", MIME_DOCX, route=ROUTE)
        assert mock_text.call_args.kwargs["route"] == ROUTE


@pytest.fixture
def pdf_run():
    with patch("extract.main.load_config", return_value=ONE_MODEL), \
         patch("extract.main.load_pdf_bytes", return_value=b"%PDF"), \
         patch("extract.main.pdf_page_count", return_value=1), \
         patch("extract.main.load_settings", return_value=dict(SETTING_DEFAULTS)), \
         patch("extract.main.extract_text_with_pdfplumber", return_value="text"), \
         patch("extract.main.load_doc", return_value="default prompt") as load_doc_env, \
         patch("extract.main.load_doc_by_id", return_value="route prompt") as load_doc_id, \
         patch("extract.main.call_llm", return_value=(BLOCKS, {})) as call_llm, \
         patch("extract.main.write_output", return_value="drive-id") as write_output, \
         patch("extract.main.validate_extraction"), \
         patch("extract.main.log_extraction_result"), \
         patch("extract.main.publish_extraction_complete", return_value=[]) as publish:
        yield MagicMock(load_doc_env=load_doc_env, load_doc_id=load_doc_id, call_llm=call_llm,
                        write_output=write_output, publish=publish)


def saved_extraction(write_output):
    """The parsed extraction JSON written to Drive (the last write; the first is the raw response)."""
    return write_output.call_args_list[-1].args[1]


class TestPdfPath:
    def test_with_a_route_uses_its_extraction_prompt_and_saves_the_route(self, pdf_run):
        run_pdf_extraction("f1", "a.pdf", route=ROUTE)
        pdf_run.load_doc_id.assert_called_once_with("routeExtractPromptDoc0001")
        pdf_run.load_doc_env.assert_not_called()
        assert pdf_run.call_llm.call_args.args[2].startswith("route prompt")
        assert saved_extraction(pdf_run.write_output)[ROUTE_FIELD] == ROUTE
        pdf_run.publish.assert_called_once()

    def test_without_a_route_uses_the_env_prompt_and_saves_no_route(self, pdf_run):
        run_pdf_extraction("f1", "a.pdf")
        pdf_run.load_doc_env.assert_called_once_with("EXTRACTION_PROMPT_DOC_ID")
        pdf_run.load_doc_id.assert_not_called()
        assert ROUTE_FIELD not in saved_extraction(pdf_run.write_output)


class TestTextPath:
    @pytest.fixture
    def text_run(self):
        with patch("extract.main.fetch_paragraphs_from_drive", return_value=["Hello."]), \
             patch("extract.main.load_settings", return_value=dict(SETTING_DEFAULTS)), \
             patch("extract.main.write_output", return_value="drive-id") as write_output, \
             patch("extract.main.log_extraction_result"), \
             patch("extract.main.publish_extraction_complete", return_value=[]):
            yield write_output

    def test_saves_the_route(self, text_run):
        run_text_extraction("f1", "a.docx", MIME_DOCX, route=ROUTE)
        assert saved_extraction(text_run)[ROUTE_FIELD] == ROUTE

    def test_no_route_key_without_one(self, text_run):
        run_text_extraction("f1", "a.docx", MIME_DOCX)
        assert ROUTE_FIELD not in saved_extraction(text_run)


def not_found():
    """A real googleapiclient error, as the Docs API raises for a missing or unshared doc."""
    return HttpError(httplib2.Response({"status": 404}), b'{"error": {"message": "Not found"}}')


class TestPromptFallback:
    @patch("extract.main.load_doc", return_value="default prompt")
    @patch("extract.main.load_doc_by_id", return_value="route prompt")
    def test_uses_the_routes_prompt(self, _by_id, _env):
        assert load_extraction_prompt(ROUTE) == ("route prompt", "")

    @patch("extract.main.load_doc", return_value="default prompt")
    def test_no_route_uses_the_default_without_a_note(self, _env):
        assert load_extraction_prompt(None) == ("default prompt", "")

    @pytest.mark.parametrize("prompt", [None, {}, {"docId": ""}, "routeExtractPromptDoc0001"])
    @patch("extract.main.load_doc", return_value="default prompt")
    def test_a_route_without_a_usable_prompt_falls_back_with_a_note(self, _env, prompt, caplog):
        route = {**ROUTE, "extractionPrompt": prompt}
        text, fallback = load_extraction_prompt(route)
        assert text == "default prompt"
        assert fallback == "The route has no extraction prompt; used the default (EXTRACTION_PROMPT_DOC_ID)."
        assert "Input Documents/Child Support/Spanish/Flyers" in caplog.text

    @patch("extract.main.load_doc", return_value="default prompt")
    @patch("extract.main.load_doc_by_id", side_effect=not_found())
    def test_an_unreadable_route_prompt_falls_back_with_a_note(self, _by_id, _env):
        text, fallback = load_extraction_prompt(ROUTE)
        assert text == "default prompt"
        assert fallback.startswith("The route's extraction prompt (routeExtractPromptDoc0001) couldn't be read "
                                   "(HttpError: ")
        assert fallback.endswith("used the default (EXTRACTION_PROMPT_DOC_ID).")

    def test_the_fallback_note_is_saved_in_the_extraction(self, pdf_run):
        pdf_run.load_doc_id.side_effect = not_found()
        run_pdf_extraction("f1", "a.pdf", route=ROUTE)
        saved = saved_extraction(pdf_run.write_output)
        assert saved[ROUTE_FIELD] == ROUTE
        assert saved[PROMPT_FALLBACK_FIELD].startswith("The route's extraction prompt")
        assert pdf_run.call_llm.call_args.args[2].startswith("default prompt")
        pdf_run.publish.assert_called_once()

    def test_no_note_when_the_routes_prompt_was_used(self, pdf_run):
        run_pdf_extraction("f1", "a.pdf", route=ROUTE)
        assert PROMPT_FALLBACK_FIELD not in saved_extraction(pdf_run.write_output)

    @pytest.mark.parametrize("err", [
        HttpError(httplib2.Response({"status": 503}), b'{"error": {"message": "Backend Error"}}'),
        HttpError(httplib2.Response({"status": 429}), b'{"error": {"message": "Rate limit"}}'),
        # Drive / Docs also send rate limits as 403 with a rate-limit reason
        # (a real body, with "message": googleapiclient only parses error_details when it's there)
        HttpError(httplib2.Response({"status": 403}), json.dumps({"error": {
            "code": 403, "message": "User rate limit exceeded.", "errors": [
                {"domain": "usageLimits", "reason": "userRateLimitExceeded", "message": "User rate limit exceeded."}]}}).encode()),
        ConnectionResetError("connection reset"),
        httplib2.ServerNotFoundError("Unable to find the server at docs.googleapis.com"),  # DNS
        google_auth_exceptions.TransportError("metadata server unreachable"),             # token fetch
    ])
    @patch("extract.main.load_doc", return_value="default prompt")
    def test_a_temporary_error_raises_instead_of_falling_back(self, load_default, err):
        # Retried later with its own prompt (the run fails; the Orchestrator resends)
        with patch("extract.main.load_doc_by_id", side_effect=err), pytest.raises(type(err)):
            load_extraction_prompt(ROUTE)
        load_default.assert_not_called()

    @patch("extract.main.notify_extraction_failed")
    @patch("extract.main.log_extraction_failure")
    @patch("extract.main.load_doc", side_effect=not_found())
    @patch("extract.main.load_doc_by_id", side_effect=not_found())
    @patch("extract.main.extract_text_with_pdfplumber", return_value="")
    @patch("extract.main.load_settings", return_value=dict(SETTING_DEFAULTS))
    @patch("extract.main.pdf_page_count", return_value=1)
    @patch("extract.main.load_pdf_bytes", return_value=b"%PDF")
    @patch("extract.main.load_config", return_value=ONE_MODEL)
    def test_fails_when_the_default_cant_be_read_either(
            self, _config, _pdf, _pages, _settings, _text, _by_id, _env, fail_row, notify):
        run_extraction("f1", "a.pdf", MIME_PDF, route=ROUTE)
        assert "HttpError" in fail_row.call_args.args[4]
        assert notify.call_args.args[1] == [REASON_FILE_NOT_FOUND]


class TestPermissionDeniedStillFallsBack:
    @patch("extract.main.load_doc", return_value="default prompt")
    def test_a_403_that_isnt_a_rate_limit_falls_back(self, _env):
        err = HttpError(httplib2.Response({"status": 403}), json.dumps({"error": {
            "code": 403, "message": "The caller does not have permission", "status": "PERMISSION_DENIED"}}).encode())
        with patch("extract.main.load_doc_by_id", side_effect=err):
            text, fallback = load_extraction_prompt(ROUTE)
        assert text == "default prompt"
        assert "couldn't be read" in fallback


class TestLoadDoc:
    @patch("loaders.google.auth.default", return_value=(MagicMock(), "proj"))
    @patch("loaders.build")
    def test_load_doc_by_id_reads_that_doc(self, mock_build, _auth):
        documents = mock_build.return_value.documents.return_value
        documents.get.return_value.execute.return_value = {"body": {"content": [
            {"paragraph": {"elements": [{"textRun": {"content": "Prompt text\n"}}]}}]}}
        assert load_doc_by_id("doc-1") == "Prompt text\n"
        documents.get.assert_called_once_with(documentId="doc-1")

    @patch("loaders.load_doc_by_id", return_value="text")
    def test_load_doc_reads_the_doc_in_the_env_var(self, mock_by_id, monkeypatch):
        monkeypatch.setenv("EXTRACTION_PROMPT_DOC_ID", "doc-env")
        assert load_doc("EXTRACTION_PROMPT_DOC_ID") == "text"
        mock_by_id.assert_called_once_with("doc-env")
