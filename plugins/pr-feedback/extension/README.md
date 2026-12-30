# AI PR Review — browser extension prototype

A reviewer-style row on GitHub PR pages (**AI review (local
OpenCode)**, next to the real Reviewers list) that asks the local
machine to run a headless OpenCode review session for that PR.
Prototype-grade: Chrome MV3 + Firefox compatible manifest,
best-effort sidebar placement with a floating-row fallback. The
row is extension-drawn only — GitHub Apps cannot be native
requested reviewers (Copilot's pending entry is a first-party
exception) — but its status is real: it polls the receiver's
`/ai-review-status` (last attempt/job/worker lifecycle) every 15s
and shows Not requested / Reviewing… / Finished / failed, with a
Request/Re-request button. Placement anchors on
`section[aria-label="Reviewers"] ul` and inserts the row as an
`<li>` directly after Copilot's row (hashed CSS-module classnames
are never selected on — they change every deploy); a 1s poll
re-injects after React re-renders wipe the node.

## Flow

```
PR page button -> content script messages background.js
               -> background POST <tunnel>/ai-review {repo, pr}
                  (background context: page CSP does not apply;
                  content-script fetches are blocked by github.com's
                  connect-src — learned the hard way)
               -> receiver.py validates X-AI-Review-Secret,
                  repo allowlist, 10-min per-PR dedupe
               -> records job (ai-review-jobs.jsonl)
               -> spawns ai-review-worker.sh (detached), which runs
                  `opencode run --standalone` in the local clone;
                  the session posts ONE COMMENT review via GitHub MCP
```

The browser never talks to GitHub APIs and holds no GitHub token —
only the trigger secret. The review posts server-side with the bot
app token, so prototype reviews are comment-only (a bot cannot
approve its own PRs; a second reviewer app would be needed for
APPROVE, which is a backend decision, not an extension one).

## Setup

1. Secret (once):

   ```sh
   openssl rand -hex 32 > ~/.config/llm-agent/ai-review-secret
   chmod 600 ~/.config/llm-agent/ai-review-secret
   ```

2. Enable the worker in the receiver service (optional; without it
   requests are recorded but nothing spawns):

   ```sh
   mkdir -p ~/.config/systemd/user/pr-feedback-receiver.service.d
   cat > ~/.config/systemd/user/pr-feedback-receiver.service.d/ai-review.conf <<EOF
   [Service]
   Environment=AI_REVIEW_WORKER=%h/projects/llm-editor-plugins/plugins/pr-feedback/ai-review-worker.sh
   Environment=AI_REVIEW_REPOS=P3rtang/org-mcp
   EOF
   systemctl --user daemon-reload
   systemctl --user restart pr-feedback-receiver
   ```

   The tunnel hostname must route `/ai-review` to the receiver —
   the existing `gh-webhook` public hostname already forwards all
   paths to `localhost:8799`, so no tunnel change is needed.

3. Load the extension:
   - Chrome: `chrome://extensions` → Developer mode → Load unpacked
     → select this `extension/` directory.
   - Firefox: `about:debugging#/runtime/this-firefox` → Load
     Temporary Add-on → select `manifest.json` here.

4. Click the extension icon and save: endpoint = your tunnel URL
   (e.g. `https://gh-webhook.p3rtang.me`), secret = the file from
   step 1. Saving also requests host permission for the endpoint
   origin (needed for the background fetch); approve it. If the
   printed secret ever leaks (chat logs, screenshots), regenerate
   step 1, restart the receiver, and paste the new value here.

5. Open any `P3rtang/org-mcp` PR → the **AI review (local
   OpenCode)** row sits under Reviewers (or floating bottom-right
   if the sidebar markup moved) → click **Request** → row status
   tracks queued/reviewing/finished; a toast confirms the click
   outcome (queued/duplicate/error) and stays until dismissed.

## Limits (prototype)

- DOM placement is heuristic; re-injection polls for 15s and the
  floating fallback always works.
- Dedupe is time-window (10 min default), not head-SHA based — the
  extension doesn't scrape SHAs. Re-request after a new push works
  once the window passes; tighten with a worker-side SHA check
  later.
- Worker requires the repo cloned at `~/projects/<repo-name>` and
  a working headless OpenCode + GitHub MCP setup. Review content
  follows the generalized `../review-template.md` (severity
  taxonomy, evidence rules, summary/inline formats), with an
  optional per-repo `.ai-review.md` overlay; `AI_REVIEW_MODEL`
  pins the session model.
- No formal approval: COMMENT reviews only until a distinct
  reviewer identity exists.

## Test

Backend route is covered without a browser or model calls:

```sh
python3 ../tests/ai-review-receiver-test.py
```
