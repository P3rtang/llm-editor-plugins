#!/usr/bin/env python3
"""Live test for receiver.py's /ai-review route (prototype).

Boots the receiver on a scratch port with a temp secret, temp job
log, and a fake worker that records its argv, then verifies:
unauthenticated -> 401, bad repo -> 400, valid -> recorded+spawned,
immediate repeat -> duplicate (dedupe window), other PR -> recorded.
No model calls, no GitHub calls.

Run: python3 tests/ai-review-receiver-test.py
"""

import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PORT = 18799
BASE = f"http://127.0.0.1:{PORT}"


def get_status(repo: str, pr: int, secret: str | None = None) -> tuple[int, dict]:
    req = urllib.request.Request(
        BASE + f"/ai-review-status?repo={repo}&pr={pr}",
        headers={"X-AI-Review-Secret": secret} if secret else {},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read())


def post(path: str, payload: dict, secret: str | None = None) -> tuple[int, dict]:
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(payload).encode(),
        headers={
            "Content-Type": "application/json",
            **({"X-AI-Review-Secret": secret} if secret else {}),
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read())


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        secret_file = tmp / "ai-review-secret"
        secret_file.write_text("test-secret\n")
        log_file = tmp / "jobs.jsonl"
        worker_log = tmp / "worker-argv.log"
        worker = tmp / "fake-worker.sh"
        worker.write_text(f'#!/usr/bin/env bash\necho "$@" >> {worker_log}\n')
        worker.chmod(0o755)

        env = {
            **os.environ,
            "RECEIVER_PORT": str(PORT),
            "AI_REVIEW_SECRET_FILE": str(secret_file),
            "AI_REVIEW_LOG": str(log_file),
            "AI_REVIEW_WORKER": str(worker),
            "AI_REVIEW_STATUS_LOG": str(tmp / "status.jsonl"),
            "AI_REVIEW_REPOS": "P3rtang/org-mcp",
            "PR_FEEDBACK_FLAG": str(tmp / "flag"),
            "PR_FEEDBACK_LOG": str(tmp / "events.jsonl"),
            "GH_WEBHOOK_SECRET_FILE": str(tmp / "webhook-secret"),
        }
        (tmp / "webhook-secret").write_text("wh-secret\n")

        proc = subprocess.Popen(
            [sys.executable, str(ROOT / "receiver.py")],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            for _ in range(50):
                try:
                    with urllib.request.urlopen(BASE + "/healthz", timeout=2) as resp:
                        if resp.status == 200:
                            break
                except OSError:
                    time.sleep(0.1)
            else:
                raise SystemExit("receiver did not come up")

            cases = [
                # name, payload, secret, want_status, want_body_status
                ("no secret", {"repo": "P3rtang/org-mcp", "pr": 61}, None, 401, "bad_secret"),
                ("wrong secret", {"repo": "P3rtang/org-mcp", "pr": 61}, "nope", 401, "bad_secret"),
                ("repo not allowlisted", {"repo": "evil/repo", "pr": 1}, "test-secret", 400, "invalid_request"),
                ("valid request", {"repo": "P3rtang/org-mcp", "pr": 61}, "test-secret", 200, "recorded"),
                ("dedupe repeat", {"repo": "P3rtang/org-mcp", "pr": 61}, "test-secret", 200, "duplicate"),
                ("other PR", {"repo": "P3rtang/org-mcp", "pr": 62}, "test-secret", 200, "recorded"),
            ]
            failures = 0
            for name, payload, secret, want_code, want_body in cases:
                code, body = post("/ai-review", payload, secret)
                ok = code == want_code and body.get("status") == want_body
                print(f"{'PASS' if ok else 'FAIL'} {name}: HTTP {code} {body}")
                failures += 0 if ok else 1

            time.sleep(0.3)
            spawned = worker_log.read_text().splitlines() if worker_log.exists() else []
            want_spawned = ["P3rtang/org-mcp 61", "P3rtang/org-mcp 62"]
            ok = spawned == want_spawned
            print(f"{'PASS' if ok else 'FAIL'} worker spawned once per new PR: {spawned}")
            failures += 0 if ok else 1

            jobs = [json.loads(line) for line in log_file.read_text().splitlines()] if log_file.exists() else []
            ok = [j["pr"] for j in jobs] == [61, 62]
            print(f"{'PASS' if ok else 'FAIL'} job log rows: {[j.get('pr') for j in jobs]}")
            failures += 0 if ok else 1

            ok = len(jobs) == 2 and all(j.get("spawned") is True for j in jobs)
            print(f"{'PASS' if ok else 'FAIL'} jobs record spawned=True: {[j.get('spawned') for j in jobs]}")
            failures += 0 if ok else 1

            code, body = get_status("P3rtang/org-mcp", 61)
            ok = code == 401 and body.get("status") == "bad_secret"
            print(f"{'PASS' if ok else 'FAIL'} status without secret -> 401: HTTP {code} {body}")
            failures += 0 if ok else 1

            code, body = get_status("P3rtang/org-mcp", 61, "test-secret")
            attempt = body.get("last_attempt") or {}
            job = body.get("last_job") or {}
            ok = (
                code == 200
                and attempt.get("outcome") == "duplicate"
                and job.get("pr") == 61
                and job.get("spawned") is True
            )
            print(f"{'PASS' if ok else 'FAIL'} status after jobs: HTTP {code} attempt={attempt} job_pr={job.get('pr')}")
            failures += 0 if ok else 1

            code, body = get_status("P3rtang/org-mcp", 999, "test-secret")
            ok = code == 200 and body.get("last_job") is None and body.get("last_attempt") is None
            print(f"{'PASS' if ok else 'FAIL'} status for untouched PR is empty: HTTP {code} {body}")
            failures += 0 if ok else 1

            return 1 if failures else 0
        finally:
            proc.terminate()
            proc.wait(timeout=5)


if __name__ == "__main__":
    raise SystemExit(main())
