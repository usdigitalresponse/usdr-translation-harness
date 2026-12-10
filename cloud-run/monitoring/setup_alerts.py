#!/usr/bin/env python3
"""Create or update the translation pipeline's alerts in one Google Cloud project.

    python3 setup_alerts.py <project-id> <email> [<email> ...]

Run from cloud-run/monitoring/ with a gcloud login that can manage logging
metrics and Cloud Monitoring in the project. Safe to re-run: each step updates
what already exists instead of adding a copy.

1. Log-based metrics the alerts use (pipeline_stage_status, pipeline_runs_per_file),
   created or updated from log-based-metrics/.
2. An email notification channel per address (an existing channel for the same
   address is reused).
3. The alert policies in alert-policies/, matched by display name (an existing
   policy is replaced), each notifying all the given addresses. Pass every
   address each time: the list replaces the previous one.

Before changing anything it prints the gcloud account and project it will use
and asks to continue. Uses the Cloud Monitoring REST API with
`gcloud auth print-access-token`, so it needs no gcloud alpha/beta components.
The token is never printed. Standard library only.

Run it in your own terminal, not through an AI coding assistant: like any
gcloud command, it acts with your login.
"""

import json
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
METRICS = [
    HERE / "log-based-metrics" / "pipeline-stage-status.json",
    HERE / "log-based-metrics" / "pipeline-runs-per-file.json",
]
POLICIES_DIR = HERE / "alert-policies"
MONITORING_API = "https://monitoring.googleapis.com/v3"
EMAIL_CHANNEL_TYPE = "email"
PAGE_SIZE = 1000
CONFIRM_ANSWERS = {"y", "yes"}


def gcloud(*args, check=True):
    return subprocess.run(["gcloud", *args], capture_output=True, text=True, check=check)


def active_account():
    return gcloud("config", "get-value", "account").stdout.strip()


def confirm(project, emails):
    """Say whose login and which project will be changed; continue only on yes."""
    policy_count = len(list(POLICIES_DIR.glob("*.json")))
    print(f"Using gcloud account {active_account() or '(none)'} on project {project}.")
    print(f"This will create or update {len(METRICS)} log-based metrics, {policy_count} alert "
          f"policies and an email channel for each of: {', '.join(emails)}.")
    try:
        answer = input("Continue? [y/N] ")
    except EOFError:
        answer = ""
    if answer.strip().lower() not in CONFIRM_ANSWERS:
        sys.exit("Stopped: nothing was changed.")


def access_token():
    return gcloud("auth", "print-access-token").stdout.strip()


def api(method, url, project, token, body=None):
    """Call the Monitoring API; the project is billed for quota (x-goog-user-project)."""
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": f"Bearer {token}",
        "x-goog-user-project": project,
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(request) as response:
            return json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as err:
        sys.exit(f"{method} {url} failed: {err.code} {err.read().decode()[:500]}")


def ensure_metric(path, project):
    name = json.loads(path.read_text())["name"]
    # --billing-project: without it gcloud bills its own shared quota, which can 429 and hang
    project_flags = [f"--project={project}", f"--billing-project={project}"]
    exists = gcloud("logging", "metrics", "describe", name, *project_flags, check=False).returncode == 0
    action = "update" if exists else "create"
    gcloud("logging", "metrics", action, name, *project_flags, f"--config-from-file={path}")
    print(f"Log-based metric {name}: {action}d")


def ensure_email_channels(emails, project, token):
    base = f"{MONITORING_API}/projects/{project}/notificationChannels"
    query = urllib.parse.urlencode({"filter": f'type="{EMAIL_CHANNEL_TYPE}"', "pageSize": PAGE_SIZE})
    existing = api("GET", f"{base}?{query}", project, token).get("notificationChannels", [])
    by_email = {c.get("labels", {}).get("email_address", "").lower(): c["name"] for c in existing}
    names = []
    for email in emails:
        name = by_email.get(email.lower())
        if name:
            print(f"Email channel for {email}: already exists")
        else:
            created = api("POST", base, project, token, {
                "type": EMAIL_CHANNEL_TYPE,
                "displayName": f"Translation pipeline alerts: {email}",
                "labels": {"email_address": email},
            })
            name = created["name"]
            print(f"Email channel for {email}: created")
        names.append(name)
    return names


def ensure_policies(channel_names, project, token):
    base = f"{MONITORING_API}/projects/{project}/alertPolicies"
    query = urllib.parse.urlencode({"pageSize": PAGE_SIZE})
    existing = api("GET", f"{base}?{query}", project, token).get("alertPolicies", [])
    by_display_name = {p["displayName"]: p["name"] for p in existing}
    for path in sorted(POLICIES_DIR.glob("*.json")):
        policy = json.loads(path.read_text())
        policy["notificationChannels"] = channel_names
        name = by_display_name.get(policy["displayName"])
        if name:
            # PATCH without an update mask replaces the whole policy with this file
            api("PATCH", f"{MONITORING_API}/{name}", project, token, {**policy, "name": name})
            print(f"Alert policy \"{policy['displayName']}\": updated")
        else:
            # A just-created log-based metric can take a minute to be usable here;
            # if this fails with "metric not found", wait and re-run
            api("POST", base, project, token, policy)
            print(f"Alert policy \"{policy['displayName']}\": created")


def main():
    if len(sys.argv) < 3:
        sys.exit("Usage: python3 setup_alerts.py <project-id> <email> [<email> ...]")
    project, emails = sys.argv[1], sys.argv[2:]
    confirm(project, emails)
    for path in METRICS:
        ensure_metric(path, project)
    token = access_token()
    channels = ensure_email_channels(emails, project, token)
    ensure_policies(channels, project, token)
    print(f"Done: {len(channels)} email address(es) will get the pipeline alerts.")


if __name__ == "__main__":
    main()
