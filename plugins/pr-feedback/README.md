# pr-feedback

Notify the agent immediately when new feedback lands on a GitHub PR,
instead of the human having to ping the session manually.

One host-agnostic watch engine (`core.mjs`: GitHub polling with the
`p3rtang-agent[bot]` installation token, webhook-flag wakeup,
one-shot delivery, auto-stop on PR close/merge) with a thin adapter
per harness:

| Harness | Adapter | Delivery | Status |
|---|---|---|---|
| OpenCode | `opencode/pr-feedback.js` plugin (`/watchpr`, `pr_feedback_watch` tool) | `ctx.session.prompt` (steer) | live, in daily use |
| Copilot CLI | `copilot/extension.mjs` extension (`/watchpr`, same tools) | `session.send({prompt})` | live-verified load + tool call (needs `--experimental`) |
| Copilot app | same extension dir + `copilot-plugin/` Agent Plugin package | `session.send` / hooks | adapter installed; in-app live test pending |
| VS Code (Copilot harness) | `copilot-plugin/` Agent Plugin (skill + `sessionStart`/`agentStop` drain hooks) over `daemon.mjs` inbox | next turn / forced turn after idle | unit-tested; live VS Code test pending (no VS Code on the dev box) |
| Zed (stretch) | none native — run OpenCode or Copilot CLI as an ACP external agent in Zed; their adapters load inside the agent process | same as the agent's adapter | documented path only |
| Anywhere else | `watch.sh` background shell + `receiver.py` flag | process exit wakes the session | fallback |

Install any adapter with `./install.sh <opencode|copilot|app|vscode|daemon>`.

State is per-adapter (no double delivery): OpenCode persists in
plugin storage, the Copilot extension in
`~/.local/state/llm-editor-plugins/pr-feedback-watches-copilot.json`,
the daemon in `pr-feedback-watches.json` (+ `pr-feedback-inbox.json`
for hook draining). Arming the same PR in two harnesses delivers in
both.

## Why polling + (optional) webhook

GitHub webhooks need a publicly reachable HTTPS endpoint, and agent
sessions are not webhook receivers. With a Cloudflare Tunnel already
on the machine, though, the bridge is cheap and safe enough:
webhook → tunnel → localhost receiver → flag file → watcher.
Polling every ~45s remains the fallback underneath, so the watcher
works even with no tunnel at all.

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
`/tmp/opencode/pr-feedback-new`, which every adapter checks every
second — delivery wakes the session in ~1s. (The flag path is a
historical OpenCode-flavored default; override with
`PR_FEEDBACK_FLAG` everywhere.)

## OpenCode plugin

`opencode/pr-feedback.js` (source) is bundled by `install.sh` into a
single file at `~/.config/opencode/plugins/pr-feedback.js`:

- `/watchpr <owner/repo#number|number>` command, or the agent-facing
  `pr_feedback_watch` / `pr_feedback_unwatch` tools,
- polls the three feedback endpoints with a minted
  `p3rtang-agent[bot]` installation token (in-process JWT via
  `~/.config/llm-agent/app.env` + `github-app.pem`, cached ~1h),
- also watches the webhook receiver's flag file every second,
- on new feedback: prompts the armed session with the new items and
  stops (one-shot; re-arm with `/watchpr`). Watches survive plugin
  reloads via plugin storage. A PR that closes/merges stops its
  watch silently instead of polling forever.

## Copilot CLI / Copilot app extension

`copilot/extension.mjs` joins the session through the bundled
Copilot SDK (`@github/copilot-sdk/extension`) and registers the
same `/watchpr` + `pr_feedback_watch`/`pr_feedback_unwatch` surface;
feedback is delivered with `session.send({prompt})`.

```sh
./install.sh copilot   # -> ~/.copilot/extensions/pr-feedback/
copilot --experimental # extensions are experimental in the CLI
```

Notes:

- The installed package is self-contained (`extension.mjs` +
  `core.mjs`); `install.sh` copies the real core over the
  repo-layout shim.
- The GitHub Copilot app loads the same `~/.copilot/extensions/`
  directory (and Agent Plugins via Customize), so this adapter is
  expected to work there unchanged; it has not been live-tested in
  the app from this machine yet.
- SDK shape: CLI 1.0.x takes flat `tools`/`commands` arrays
  (verified against the bundled SDK types and a live probe). The
  adapter retries the newer nested `{definitions}` shape if the
  flat registration throws.

## VS Code (Agent Plugin + daemon)

VS Code's Copilot harness has no proactive-prompt API for
extensions, so delivery goes through lifecycle hooks:

1. `daemon.mjs` polls armed PRs and appends notifications to
   `~/.local/state/llm-editor-plugins/pr-feedback-inbox.json`
   (one-shot per watch; auto-starts on `arm`, or run it under
   systemd via `deploy/pr-feedbackd.service`).
2. The Agent Plugin package in `copilot-plugin/` registers the
   `watch-pr` skill (teaches the agent to arm watches) and two
   hooks running `scripts/drain-inbox.cjs`:
   - `sessionStart` → injects drained texts as `additionalContext`,
   - `agentStop` → `{decision: "block", reason}` forcing one more
     turn carrying the feedback, so an idle finished turn wakes up.
3. Drain is repo-scoped (workspace git remote): entries for other
   repos stay queued for their own sessions.

Install: `./install.sh vscode` prints the `chat.pluginLocations`
snippet. The same package installs in the Copilot app (Customize →
add marketplace/local plugin) and via
`copilot plugin install <path>` / `--plugin-dir` for the CLI.

Known limits: delivery happens at the next turn boundary, not
mid-turn instantly (nothing in the VS Code harness can interrupt
an idle chat with a new prompt today); `agentStop` block output is
Claude-hook-shaped and should be confirmed live in VS Code.

## Zed (stretch)

Zed has no first-party API for an editor extension to inject a
prompt into an agent thread: external agents are whole ACP harness
processes (OpenCode, Copilot CLI, …) that own their session.
The supported path is therefore to run one of those agents as a
Zed external agent (ACP Registry) — the pr-feedback adapters above
load inside the agent process exactly as they do standalone, no
Zed-side code needed. A Zed terminal thread running `watch.sh` is
the editor-native fallback.

## Standalone fallback (any harness)

`watch.sh` baselines the latest timestamp of each PR feedback
endpoint, then polls (plus the webhook flag every second). On the
first newer item it prints the entries and exits 0 — run it as a
background shell command and session completion wakes the agent.

```sh
watch.sh P3rtang/org-mcp 59
GH_REPO=P3rtang/org-mcp PR=59 POLL=30 watch.sh
```

Requires `gh` authenticated (or `PR_FEEDBACK_MINT` pointing at
`tools/github-app-token/mint-token.sh` for bot auth). Exit codes:
`0` = new feedback, `2` = usage/setup error. PR-close termination
is handled by the JS adapters/daemon; `watch.sh` keeps polling a
closed PR until killed (it predates the adapters).

## AI review prototype (browser extension button)

`extension/` adds an injectable **Request AI review** button on PR
pages (Chrome MV3 / Firefox). A click POSTs to the receiver's
`/ai-review` route (`X-AI-Review-Secret`, repo allowlist, per-PR
dedupe window); the receiver records the job and, when
`AI_REVIEW_WORKER` is set, spawns `ai-review-worker.sh`, which runs
one headless OpenCode session that posts a single COMMENT review.
Record-only by default — deploying the route never surprise-spawns
model sessions. Setup, wiring, and limits: `extension/README.md`.

## Tests

Fake-host harnesses (no live GitHub, no model calls):

```sh
bun build opencode/pr-feedback.js --target=node --format=esm --outfile /tmp/prfb.js
node tests/opencode-harness.mjs /tmp/prfb.js
node tests/copilot-harness.mjs "$PWD"
node tests/drain-hook-test.mjs "$PWD"
node tests/daemon-test.mjs "$PWD"
```

Env overrides: `GH_APP_ENV_FILE`, `GH_APP_PEM`, `PR_FEEDBACK_FLAG`,
`PR_FEEDBACK_POLL_MS`, `PR_FEEDBACK_STATE_DIR`.
