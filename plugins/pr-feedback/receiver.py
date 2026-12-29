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
  POST /ai-review            browser-extension review requests
                             (X-AI-Review-Secret header; records a job
                             and optionally spawns AI_REVIEW_WORKER)
  GET  /healthz              "ok" liveness probe
Everything else: 404. Bad signature: 401.
"""

import hashlib
import hmac
import json
import os
import subprocess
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

# AI-review requests (browser extension prototype): a shared-secret
# POST records a job and, when AI_REVIEW_WORKER points at a worker
# script, spawns it detached with (repo, pr). Record-only by default
# so deploying the route can never surprise-spawn model sessions.
AI_REVIEW_SECRET_FILE = Path(
    os.environ.get(
        "AI_REVIEW_SECRET_FILE",
        str(Path.home() / ".config/llm-agent/ai-review-secret"),
    )
)
AI_REVIEW_REPOS = {
    r.strip()
    for r in os.environ.get("AI_REVIEW_REPOS", "P3rtang/org-mcp").split(",")
    if r.strip()
}
AI_REVIEW_LOG = Path(
    os.environ.get(
        "AI_REVIEW_LOG",
        str(Path.home() / ".local/state/llm-editor-plugins/ai-review-jobs.jsonl"),
    )
)
AI_REVIEW_WORKER = os.environ.get("AI_REVIEW_WORKER", "")
AI_REVIEW_DEDUPE_SECONDS = int(os.environ.get("AI_REVIEW_DEDUPE_SECONDS", "600"))
AI_REVIEW_STATUS_LOG = Path(
    os.environ.get(
        "AI_REVIEW_STATUS_LOG",
        str(Path.home() / ".local/state/llm-editor-plugins/ai-review-status.jsonl"),
    )
)


def load_ai_review_secret() -> str:
    try:
        return AI_REVIEW_SECRET_FILE.read_text().strip()
    except OSError:
        return ""


def ai_review_recent(repo: str, pr_number: int) -> bool:
    """True when a job for this PR was recorded inside the dedupe window."""
    if not AI_REVIEW_LOG.exists():
        return False
    cutoff = time.time() - AI_REVIEW_DEDUPE_SECONDS
    for line in AI_REVIEW_LOG.read_text().splitlines()[-50:]:
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            continue
        if (
            record.get("repo") == repo
            and record.get("pr") == pr_number
            and record.get("received_at_epoch", 0) >= cutoff
        ):
            return True
    return False


def log_ai_review_attempt(outcome: str, repo: str = "", pr_number: int = 0) -> None:
    """Append every /ai-review attempt (outcome only, never secrets)
    so a silent browser-side failure is distinguishable from a
    rejected request (e.g. stale secret after rotation)."""
    attempts_log = AI_REVIEW_LOG.with_name("ai-review-attempts.jsonl")
    attempts_log.parent.mkdir(parents=True, exist_ok=True)
    record = {
        "received_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "outcome": outcome,
        "repo": repo,
        "pr": pr_number,
    }
    with attempts_log.open("a") as fh:
        fh.write(json.dumps(record) + "\n")


def ai_review_status(repo: str, pr_number: int) -> dict:
    """Latest attempt, job, and worker lifecycle event for one PR.

    Powers the extension's reviewer-row status (not requested /
    reviewing / finished / failed). Worker lifecycle lines are
    appended by ai-review-worker.sh itself (running at spawn,
    done/error with the opencode exit code at exit); attempts and
    jobs come from this receiver's own logs.
    """

    def latest(path: Path) -> dict | None:
        if not path.exists():
            return None
        found = None
        for line in path.read_text().splitlines():
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if record.get("repo") == repo and record.get("pr") == pr_number:
                found = record
        return found

    attempts_log = AI_REVIEW_LOG.with_name("ai-review-attempts.jsonl")

    return {
        "repo": repo,
        "pr": pr_number,
        "last_attempt": latest(attempts_log),
        "last_job": latest(AI_REVIEW_LOG),
        "last_worker_event": latest(AI_REVIEW_STATUS_LOG),
    }


def spawn_ai_review_worker(repo: str, pr_number: int) -> bool:
    """Spawn the configured worker detached; False when unconfigured/dead."""
    if not AI_REVIEW_WORKER or not Path(AI_REVIEW_WORKER).exists():
        return False
    log_path = AI_REVIEW_LOG.with_name("ai-review-worker.log")
    log_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with log_path.open("ab") as log:
            subprocess.Popen(
                [AI_REVIEW_WORKER, repo, str(pr_number)],
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        return True
    except OSError:
        return False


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

    def _reply_json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path == "/healthz":
            self._reply(200, b"ok\n")
            return

        path, _, query = self.path.partition("?")
        if path == "/ai-review-status":
            secret = load_ai_review_secret()
            if not secret:
                self._reply_json(503, {"status": "not_configured"})
                return
            if not hmac.compare_digest(self.headers.get("X-AI-Review-Secret", ""), secret):
                self._reply_json(401, {"status": "bad_secret"})
                return

            from urllib.parse import parse_qs

            params = parse_qs(query)
            repo = (params.get("repo") or [""])[0]
            try:
                pr_number = int((params.get("pr") or ["0"])[0])
            except ValueError:
                pr_number = 0

            if repo not in AI_REVIEW_REPOS or pr_number <= 0:
                self._reply_json(400, {"status": "invalid_request"})
                return

            self._reply_json(200, ai_review_status(repo, pr_number))
            return

        self._reply(404)

    def _handle_ai_review(self, length: int) -> None:
        secret = load_ai_review_secret()
        if not secret:
            log_ai_review_attempt("not_configured")
            self._reply_json(503, {"status": "not_configured"})
            return

        given = self.headers.get("X-AI-Review-Secret", "")
        if not hmac.compare_digest(given, secret):
            log_ai_review_attempt("bad_secret")
            self._reply_json(401, {"status": "bad_secret"})
            return

        try:
            payload = json.loads(self.rfile.read(length) if length else b"{}")
        except json.JSONDecodeError:
            self._reply_json(400, {"status": "bad_json"})
            return

        repo = str(payload.get("repo") or "")
        try:
            pr_number = int(payload.get("pr"))
        except (TypeError, ValueError):
            pr_number = 0

        if repo not in AI_REVIEW_REPOS or pr_number <= 0:
            log_ai_review_attempt("invalid_request", repo, pr_number)
            self._reply_json(400, {"status": "invalid_request"})
            return

        if ai_review_recent(repo, pr_number):
            log_ai_review_attempt("duplicate", repo, pr_number)
            self._reply_json(200, {"status": "duplicate"})
            return

        spawned = spawn_ai_review_worker(repo, pr_number)

        record = {
            "received_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "received_at_epoch": int(time.time()),
            "event": "ai_review_request",
            "repo": repo,
            "pr": pr_number,
            "spawned": spawned,
        }

        AI_REVIEW_LOG.parent.mkdir(parents=True, exist_ok=True)
        with AI_REVIEW_LOG.open("a") as fh:
            fh.write(json.dumps(record) + "\n")

        log_ai_review_attempt("recorded", repo, pr_number)
        self._reply_json(200, {"status": "recorded", "spawned": spawned})

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)

        if self.path.split("?")[0] == "/ai-review":
            self._handle_ai_review(length)
            return

        if self.path.split("?")[0] != "/github/pr-feedback":
            self._reply(404)
            return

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
