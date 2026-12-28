#!/usr/bin/env python3
"""GitHub webhook receiver for PR-feedback wakeups.

Listens on localhost (published via a Cloudflare Tunnel hostname),
verifies the GitHub HMAC signature, records review/comment events
for pull requests, and touches a flag file. The companion watch.sh
polls GitHub as a fallback but checks the flag every second, so a
webhook delivery wakes the agent session almost immediately instead
of at the next poll tick.

Stdlib only. Configuration by env:
  RECEIVER_HOST        bind address (default 127.0.0.1 — tunnel origin)
  RECEIVER_PORT        listen port (default 8799)
  GH_WEBHOOK_SECRET_FILE  HMAC secret file
                       (default ~/.config/llm-agent/webhook-secret)
  PR_FEEDBACK_FLAG     flag file to touch (default /tmp/opencode/pr-feedback-new)
  PR_FEEDBACK_LOG      JSONL event log
                       (default ~/.local/state/llm-editor-plugins/pr-events.jsonl)

Routes:
  POST /github/pr-feedback   GitHub webhook deliveries
  GET  /healthz              "ok" liveness probe
Everything else: 404. Bad signature: 401.
"""

import hashlib
import hmac
import json
import os
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = os.environ.get("RECEIVER_HOST", "127.0.0.1")
PORT = int(os.environ.get("RECEIVER_PORT", "8799"))
SECRET_FILE = Path(
    os.environ.get(
        "GH_WEBHOOK_SECRET_FILE",
        str(Path.home() / ".config/llm-agent/webhook-secret"),
    )
)
FLAG = Path(os.environ.get("PR_FEEDBACK_FLAG", "/tmp/opencode/pr-feedback-new"))
LOG = Path(
    os.environ.get(
        "PR_FEEDBACK_LOG",
        str(Path.home() / ".local/state/llm-editor-plugins/pr-events.jsonl"),
    )
)

INTERESTING = {
    "pull_request_review_comment",
    "pull_request_review",
    "issue_comment",
}


def load_secret() -> bytes:
    try:
        return SECRET_FILE.read_text().strip().encode()
    except OSError:
        return b""


def extract(event: str, payload: dict) -> dict | None:
    """Pull (repo, pr_number, sender, url) out of a webhook payload.

    Returns None for events that are not PR feedback (plain issues,
    pushes, pings we still ack, ...).
    """
    repo = (payload.get("repository") or {}).get("full_name", "")

    pr_number = None
    pr = payload.get("pull_request") or {}
    if pr.get("number"):
        pr_number = pr["number"]
    elif event == "issue_comment":
        issue = payload.get("issue") or {}
        if issue.get("pull_request"):
            pr_number = issue.get("number")

    if not repo or not pr_number:
        return None

    comment = payload.get("comment") or {}
    review = payload.get("review") or {}
    sender = (payload.get("sender") or {}).get("login", "")
    url = comment.get("html_url") or review.get("html_url") or pr.get("html_url", "")

    return {
        "received_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "event": event,
        "repo": repo,
        "pr": pr_number,
        "sender": sender,
        "url": url,
        "action": payload.get("action", ""),
        "merged": bool(pr.get("merged")),
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # keep journals quiet
        pass

    def _reply(self, code: int, body: bytes = b"") -> None:
        self.send_response(code)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path == "/healthz":
            self._reply(200, b"ok\n")
        else:
            self._reply(404)

    def do_POST(self) -> None:
        if self.path.split("?")[0] != "/github/pr-feedback":
            self._reply(404)
            return

        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""

        secret = load_secret()
        if not secret:
            self._reply(503, b"webhook secret not configured\n")
            return

        given = self.headers.get("X-Hub-Signature-256", "")
        expected = "sha256=" + hmac.new(secret, body, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, given):
            self._reply(401, b"bad signature\n")
            return

        event = self.headers.get("X-GitHub-Event", "")
        if event == "ping":
            self._reply(200, b"pong\n")
            return

        try:
            payload = json.loads(body or b"{}")
        except json.JSONDecodeError:
            self._reply(400, b"bad json\n")
            return

        # PR closed/merged is interesting too: it wakes the watcher
        # so it can terminate itself instead of polling a dead PR.
        record = None
        if event in INTERESTING or (event == "pull_request" and payload.get("action") == "closed"):
            record = extract(event, payload)
        if record:
            LOG.parent.mkdir(parents=True, exist_ok=True)
            with LOG.open("a") as fh:
                fh.write(json.dumps(record) + "\n")
            FLAG.parent.mkdir(parents=True, exist_ok=True)
            FLAG.touch()

        self._reply(200, b"recorded\n" if record else b"ignored\n")


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"pr-feedback receiver on http://{HOST}:{PORT} (flag={FLAG})", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
