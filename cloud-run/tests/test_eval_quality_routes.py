"""Eval Quality and routes: the rubric of the routing-sheet row a review doc
was translated with. The add-on sends the doc's text, so the route is found via
the doc's usdr_translation_review Drive property → translation JSON → "route".
A route without a rubric, or an unreadable one, falls back to the default
(EVALUATION_RUBRIC_DOC_ID) with a note; temporary errors raise (the eval is
rerun). Without a route, everything is as before.
"""

import json
from http import HTTPStatus
from unittest.mock import MagicMock, patch

import httplib2
import pytest
from google.auth import exceptions as google_auth_exceptions
from googleapiclient.errors import HttpError

from eval.quality.main import (
    document_route, eval_quality, load_rubric, run_quality_eval, write_combined_result, RUBRIC_DOC_ENV_VAR,
)
from eval.quality.quality_loaders import is_temporary_error, route_for_document, REVIEW_DOC_PROPERTY

ROUTE = {
    "path": "Input Documents/Child Support/Spanish/Flyers",
    "program": "Child Support",
    "rubric": {"docId": "routeRubricDoc00000000001"},
}
MODELS = [{"role": "eval", "provider": "anthropic", "model": "claude", "active": True}]
GOOD_EVALS = [{"provider": "anthropic", "model": "claude", "weightedOverallScore": 4.2, "scores": {}}]


def http_error(status, reason=None):
    """A real googleapiclient error, with the body Google sends (message + errors)."""
    error = {"code": status, "message": f"HTTP {status}"}
    if reason:
        error["errors"] = [{"domain": "usageLimits", "reason": reason, "message": "Rate limit"}]
    return HttpError(httplib2.Response({"status": status}), json.dumps({"error": error}).encode())


class TestLoadRubric:
    @patch("eval.quality.main.load_doc", return_value="DEFAULT RUBRIC")
    def test_no_route_uses_the_default_without_a_note(self, load_default):
        assert load_rubric(None) == ("DEFAULT RUBRIC", "")
        load_default.assert_called_once_with(RUBRIC_DOC_ENV_VAR, "LOCAL_RUBRIC_PATH")

    @patch("eval.quality.main.load_doc", return_value="DEFAULT RUBRIC")
    @patch("eval.quality.main.load_doc_by_id", return_value="ROUTE RUBRIC")
    def test_uses_the_routes_rubric(self, by_id, load_default):
        assert load_rubric(ROUTE) == ("ROUTE RUBRIC", "")
        by_id.assert_called_once_with("routeRubricDoc00000000001")
        load_default.assert_not_called()

    @pytest.mark.parametrize("rubric", [None, {}, {"docId": None}])
    @patch("eval.quality.main.load_doc", return_value="DEFAULT RUBRIC")
    def test_a_route_without_a_rubric_falls_back_with_a_note(self, _default, rubric):
        text, fallback = load_rubric({**ROUTE, "rubric": rubric})
        assert text == "DEFAULT RUBRIC"
        assert fallback == "The route has no rubric; used the default (EVALUATION_RUBRIC_DOC_ID)."

    @patch("eval.quality.main.load_doc", return_value="DEFAULT RUBRIC")
    def test_an_unreadable_rubric_falls_back_with_a_note(self, _default):
        with patch("eval.quality.main.load_doc_by_id", side_effect=http_error(404)):
            text, fallback = load_rubric(ROUTE)
        assert text == "DEFAULT RUBRIC"
        assert fallback.startswith("The route's rubric (routeRubricDoc00000000001) couldn't be read (HttpError")

    @pytest.mark.parametrize("err", [
        http_error(503), http_error(429), http_error(403, "userRateLimitExceeded"),
        httplib2.ServerNotFoundError("dns"), google_auth_exceptions.TransportError("token"),
    ])
    @patch("eval.quality.main.load_doc", return_value="DEFAULT RUBRIC")
    def test_a_temporary_error_raises_instead_of_falling_back(self, load_default, err):
        with patch("eval.quality.main.load_doc_by_id", side_effect=err), pytest.raises(type(err)):
            load_rubric(ROUTE)
        load_default.assert_not_called()

    @patch("eval.quality.main.load_doc", return_value="LOCAL RUBRIC")
    def test_a_local_rubric_file_wins_for_dev(self, _default, monkeypatch):
        monkeypatch.setenv("LOCAL_RUBRIC_PATH", "/tmp/rubric.md")
        assert load_rubric(ROUTE) == ("LOCAL RUBRIC", "")


class TestIsTemporaryError:
    def test_a_403_permission_error_is_not_temporary(self):
        assert not is_temporary_error(http_error(403))
        assert not is_temporary_error(http_error(404))

    def test_rate_limits_and_network_errors_are(self):
        assert is_temporary_error(http_error(403, "rateLimitExceeded"))
        assert is_temporary_error(ConnectionResetError("reset"))


class TestRouteForDocument:
    def _drive(self, mock_build, properties):
        mock_build.return_value.files.return_value.get.return_value.execute.return_value = {"properties": properties}

    @patch("eval.quality.quality_loaders.load_translation_json", return_value={"blocks": [], "route": ROUTE})
    @patch("eval.quality.quality_loaders.build")
    @patch("eval.quality.quality_loaders.google.auth.default", return_value=(MagicMock(), "proj"))
    def test_follows_the_doc_property_to_the_translation_json(self, _auth, mock_build, load_json):
        self._drive(mock_build, {REVIEW_DOC_PROPERTY: "translation-json-1"})
        assert route_for_document("doc-1") == ROUTE
        mock_build.return_value.files.return_value.get.assert_called_once_with(
            fileId="doc-1", fields="properties", supportsAllDrives=True)
        # One Drive client for both calls
        load_json.assert_called_once_with("translation-json-1", service=mock_build.return_value)
        mock_build.assert_called_once()

    @patch("eval.quality.quality_loaders.load_translation_json")
    @patch("eval.quality.quality_loaders.build")
    @patch("eval.quality.quality_loaders.google.auth.default", return_value=(MagicMock(), "proj"))
    def test_no_property_means_no_route(self, _auth, mock_build, load_json):
        self._drive(mock_build, None)
        assert route_for_document("doc-1") is None
        load_json.assert_not_called()

    def test_document_route_falls_back_with_a_note(self, caplog):
        with patch("eval.quality.main.route_for_document", side_effect=http_error(404)):
            route, note = document_route("doc-1")
        assert route is None
        assert note.startswith("Couldn't look up the doc's route (HttpError")
        assert "used the default rubric" in caplog.text
        assert document_route(None) == (None, "")

    @pytest.mark.parametrize("err", [http_error(429), http_error(503), httplib2.ServerNotFoundError("dns")])
    def test_document_route_raises_temporary_errors(self, err):
        with patch("eval.quality.main.route_for_document", side_effect=err), pytest.raises(type(err)):
            document_route("doc-1")


class TestEndpoint:
    BODY = {"documentId": "doc-1", "contentHash": "hash-1",
            "blocks": [{"id": "b1", "original_text": "Hello", "translated_text": "Hola"}]}

    @patch("eval.quality.main.append_result_rows")
    @patch("eval.quality.main.find_latest_eval_result", return_value=None)
    @patch("eval.quality.main.load_settings", return_value={"yellow_max_blocks": 200, "eval_rerun_limit": 100})
    def test_add_on_path_uses_the_docs_route_and_saves_the_fallback(self, _settings, _latest, _rows):
        request = MagicMock()
        request.get_json.return_value = self.BODY
        with patch("eval.quality.main.document_route", return_value=(ROUTE, "")) as lookup, \
             patch("eval.quality.main.load_eval_inputs", return_value=(MODELS, "R", "a note")) as inputs, \
             patch("eval.quality.main.run_quality_eval", return_value=GOOD_EVALS), \
             patch("eval.quality.main.write_combined_result", return_value="file") as write:
            eval_quality(request)
        lookup.assert_called_once_with("doc-1")
        inputs.assert_called_once_with(ROUTE)
        assert write.call_args.kwargs["route"] == ROUTE
        assert write.call_args.kwargs["rubric_fallback"] == "a note"

    @patch("eval.quality.main.append_result_rows")
    @patch("eval.quality.main.find_latest_eval_result", return_value=None)
    @patch("eval.quality.main.load_settings", return_value={"yellow_max_blocks": 200, "eval_rerun_limit": 100})
    def test_a_failed_lookup_saves_its_note(self, _settings, _latest, _rows):
        request = MagicMock()
        request.get_json.return_value = self.BODY
        with patch("eval.quality.main.document_route", return_value=(None, "lookup note")), \
             patch("eval.quality.main.load_eval_inputs", return_value=(MODELS, "R", "")) as inputs, \
             patch("eval.quality.main.run_quality_eval", return_value=GOOD_EVALS), \
             patch("eval.quality.main.write_combined_result", return_value="file") as write:
            eval_quality(request)
        inputs.assert_called_once_with(None)
        assert write.call_args.kwargs["rubric_fallback"] == "lookup note"

    @patch("eval.quality.main.load_settings", return_value={"yellow_max_blocks": 200, "eval_rerun_limit": 100})
    def test_a_temporary_lookup_error_fails_without_calling_the_models(self, _settings):
        request = MagicMock()
        request.get_json.return_value = self.BODY
        with patch("eval.quality.main.route_for_document", side_effect=http_error(429)), \
             patch("eval.quality.main.run_quality_eval") as run:
            _, status = eval_quality(request)
        assert status == HTTPStatus.INTERNAL_SERVER_ERROR
        run.assert_not_called()

    @patch("eval.quality.main.load_translation_json", return_value={"blocks": [], "route": ROUTE})
    def test_translation_json_path_uses_its_route(self, _load):
        with patch("eval.quality.main.load_eval_inputs", return_value=(MODELS, "R", "")) as inputs, \
             patch("eval.quality.main.evaluate_with_model", return_value=GOOD_EVALS[0]):
            run_quality_eval("translation-json-1")
        inputs.assert_called_once_with(ROUTE)


class TestCombinedResult:
    @patch("eval.quality.main.write_eval_result", return_value="file")
    def test_records_the_route_path_and_fallback(self, write):
        write_combined_result("t", "doc-1", "h", GOOD_EVALS, route=ROUTE, rubric_fallback="a note")
        payload = write.call_args.args[1]
        assert payload["routePath"] == ROUTE["path"]
        assert payload["rubricFallback"] == "a note"

    @patch("eval.quality.main.write_eval_result", return_value="file")
    def test_no_route_keys_without_a_route(self, write):
        write_combined_result("t", "doc-1", "h", GOOD_EVALS)
        payload = write.call_args.args[1]
        assert "routePath" not in payload and "rubricFallback" not in payload
