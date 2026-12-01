"""Shared pytest fixtures for Cloud Run function tests."""

import os

import google.auth
import pytest

# The functions load the repo-root .env at import time, so without this a test
# that reaches real I/O would write to the live pipeline (e.g. a processing log
# row). Tests that need one of these set it explicitly with patch.dict.
LIVE_RESOURCE_SUFFIXES = ("_SHEET_ID", "_FOLDER_ID", "_DOC_ID")
LIVE_RESOURCE_PREFIXES = ("PUBSUB_TOPIC",)
# Chat webhooks: a test that reached the notifier would post to the real space
LIVE_RESOURCE_NAMES = ("GOOGLE_CHAT_WEBHOOK_URL", "HEALTH_CHECK_CHAT_WEBHOOK_URL")


@pytest.fixture(autouse=True)
def no_live_resources(monkeypatch):
    for key in list(os.environ):
        if (key.endswith(LIVE_RESOURCE_SUFFIXES) or key.startswith(LIVE_RESOURCE_PREFIXES)
                or key in LIVE_RESOURCE_NAMES):
            monkeypatch.delenv(key)


class LiveGoogleCallBlocked(RuntimeError):
    """A test tried to sign in to Google for real."""


def _no_google_credentials(*args, **kwargs):
    raise LiveGoogleCallBlocked(
        "Tests must not call Google APIs: patch the loader (or google.auth.default) in this test")


@pytest.fixture(autouse=True)
def no_live_google_calls(monkeypatch):
    # The env guard above blanks the live IDs, but a test passing a made-up ID
    # (e.g. "file-1") would still reach Drive with the developer's own
    # credentials. Every Google client here signs in via google.auth.default, so
    # refusing it stops any unstubbed call; a test that patches it (or the
    # loader) is unaffected.
    monkeypatch.setattr(google.auth, "default", _no_google_credentials)
