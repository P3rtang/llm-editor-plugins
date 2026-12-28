# opencode-pr-feedback

Notify the agent immediately when new feedback lands on a GitHub PR,
instead of the human having to ping the session manually.

## Why polling + (optional) webhook

GitHub webhooks need a publicly reachable HTTPS endpoint, and agent
sessions are not webhook receivers. With a Cloudflare Tunnel already
on the machine, though, the bridge is cheap and safe enough:
webhook → tunnel → localhost receiver → flag file → watcher.
Polling with `gh` every ~45s remains the fallback underneath, so
the watcher works even with no tunnel at all.

## Webhook setup (Cloudflare Tunnel)

1. Receiver (localhost only, stdlib Python):

   ```sh
   mkdir -p ~/.config/systemd/user
   cp deploy/pr-feedback-receiver.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now pr-feedback-receiver
   curl http://127.0.0.1:8799/healthz   # -> ok
   ```

2. Webhook secret (generated once; paste into the GitHub App form
   yourself — never into chat):

   ```sh
   mkdir -p ~/.config/llm-agent && chmod 700 ~/.config/llm-agent
   openssl rand -hex 32 > ~/.config/llm-agent/webhook-secret
   chmod 600 ~/.config/llm-agent/webhook-secret
   cat ~/.config/llm-agent/webhook-secret
   ```

3. Cloudflare dashboard (remotely-managed tunnel): add a Public
   Hostname route, e.g. `gh-webhook.p3rtang.me` → `http://localhost:8799`,
   and make sure the connector is running
   (`sudo systemctl enable --now cloudflared` on the tunnel host).

4. GitHub App settings: enable the webhook with URL
   `https://gh-webhook.p3rtang.me/github/pr-feedback`, the secret from
   step 2, and subscribe to: Pull request review comments, Pull
   request reviews, Issue comments.

The receiver verifies `X-Hub-Signature-256`, records PR
review/comment events to
`~/.local/state/llm-editor-plugins/pr-events.jsonl`, and touches
`/tmp/opencode/pr-feedback-new`, which `watch.sh` checks every
second — delivery wakes the agent session in ~1s.

## How it works now (shell watcher)

`watch.sh` baselines the latest timestamp of each PR feedback
endpoint (issue comments, review comments, submitted reviews), then
polls. On the first newer item it prints the new entries
(author, timestamp, URL, body excerpt) and exits 0.

Run it as an OpenCode **background shell command**: background
completion notifies the session, the agent wakes, fetches the full
feedback (`gh pr view <n> --comments`, reviews API), and addresses it.

```sh
# positional args, or GH_REPO / PR / POLL env vars
watch.sh P3rtang/org-mcp 59
GH_REPO=P3rtang/org-mcp PR=59 POLL=30 watch.sh
```

Requires `gh` authenticated against the target repo. Exit codes:
`0` = new feedback found (details on stdout), `2` = usage/setup error.
Poll failures (network, auth) are retried silently; the watcher only
ever exits on feedback or being killed.

## OpenCode plugin (preferred)

`opencode/pr-feedback.js` is a server plugin implementing the same
watch natively (no shell script, no `gh` subprocess):

- `/watchpr <owner/repo#number|number>` command, or the agent-facing
  `pr_feedback_watch` / `pr_feedback_unwatch` tools,
- polls the three feedback endpoints with a minted
  `p3rtang-agent[bot]` installation token (in-process JWT via
  `~/.config/llm-agent/app.env` + `github-app.pem`, cached ~1h),
- also watches the webhook receiver's flag file every second,
- on new feedback: toasts, prompts the armed session with the new
  items, and stops (one-shot; re-arm with `/watchpr`).

Install:

```sh
cp plugins/opencode-pr-feedback/opencode/pr-feedback.js ~/.config/opencode/plugins/pr-feedback.js
# then restart OpenCode
```

Env overrides: `GH_APP_ENV_FILE`, `GH_APP_PEM`, `PR_FEEDBACK_FLAG`,
`PR_FEEDBACK_POLL_MS`. The shell watcher above remains as a
standalone fallback (e.g. outside OpenCode).
