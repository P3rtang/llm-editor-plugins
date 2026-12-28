# github-app-token

Mint GitHub App installation tokens for agent work, so PR comments,
reviews, and pushes made by the agent are authored by the app bot
(`<app-slug>[bot]`) instead of the repo owner's personal account.

## Setup (one-time, browser + terminal)

1. Create the app: https://github.com/settings/apps/new
   - **App name:** something generic and reusable across repos,
     e.g. `p3rtang-agent` (must be globally unique; adjust if taken).
   - **Homepage URL:** your GitHub profile, e.g. `https://github.com/P3rtang`.
   - **Webhook:** leave inactive/empty — we poll, we don't receive webhooks.
   - **Permissions:**
     - Pull requests: Read & write
     - Issues: Read & write
     - Contents: Read & write (only if the agent should push commits)
     - Metadata: Read-only (automatic)
   - Create the app, then **Install App** → install on selected
     repositories (start with one repo; add more anytime from the
     app's installation settings).
2. On the app page: note the numeric **App ID** and, under the
   installation, the **Installation ID**.
3. On the app page: **Generate a private key** (supplied once, as a
   `.pem` download). Move it out of Downloads and lock it down:
   ```sh
   mkdir -p ~/.config/llm-agent
   mv ~/Downloads/<downloaded>.pem ~/.config/llm-agent/github-app.pem
   chmod 600 ~/.config/llm-agent/github-app.pem
   ```
   Never commit the key or paste it into chat.

## Use

```sh
export GH_APP_ID=1234567
export GH_APP_INSTALL_ID=7654321
GH_TOKEN=$(tools/github-app-token/mint-token.sh) gh api user   # verify identity/scope
GH_TOKEN=$(tools/github-app-token/mint-token.sh) gh api repos/P3rtang/org-mcp/pulls/59/comments
```

Tokens live ~1 hour; the script caches until 60s before expiry
(`/tmp/opencode/github-app-token`, mode 600).

Pushing as the bot: mint a token, push to
`https://x-access-token:$TOKEN@github.com/<owner>/<repo>.git`, and set
the repo-local author to the app bot identity —
`<app-id>+<app-slug>[bot]@users.noreply.github.com` — so commits map
to the bot avatar.

## For agents

You are `p3rtang-agent[bot]` on GitHub. Everything you author —
PR review replies, comments, reviews, pushed commits — **must** use
the app installation token, never the owner's personal `gh` auth.
Default `gh` on this machine is the owner (`P3rtang`); bare `gh`
means personal. Use the personal identity only when the user
explicitly asks you to act as themselves.

Mint (tokens expire in ~1h; the script caches and renews — never
print or echo the token itself):

```sh
set -a; . ~/.config/llm-agent/app.env; set +a   # GH_APP_ID + GH_APP_INSTALL_ID
GH_TOKEN=$(~/projects/llm-editor-plugins/tools/github-app-token/mint-token.sh) gh api ...
```

Rules:

- Installation tokens are per-repository. Verify coverage with
  `GH_TOKEN=... gh api installation/repositories`. If the repo is
  not in the installation, the bot has no access: tell the user
  instead of silently falling back to personal `gh`.
- If minting fails, stop and report. Do not fall back to personal
  auth for agent-authored actions.
- Secrets live at `~/.config/llm-agent/github-app.pem` (app key) and
  `~/.config/llm-agent/webhook-secret`: never read them into chat,
  print them, commit them, or paste them anywhere.
- Bot-authored pushes: per-commit author override (do not change
  the repo's stored git config — the owner commits here too):

  ```sh
  git -c user.name='p3rtang-agent[bot]' \
      -c user.email='6435681+p3rtang-agent[bot]@users.noreply.github.com' \
      commit -m "..."
  git push "https://x-access-token:$GH_TOKEN@github.com/<owner>/<repo>.git" <branch>
  ```

  Never persist a token in `.git/config` (no token-bearing remote URLs).
- PR-feedback watcher: run it with `PR_FEEDBACK_MINT` pointing at
  `mint-token.sh` (see `plugins/opencode-pr-feedback/`); it mints
  per check internally.
- `/user` answering 403 for installation tokens is expected — they
  authenticate as the app installation, not a user.
- **Preferred structural path:** the GitHub MCP server
  (`ghcr.io/github/github-mcp-server`) supports native GitHub App
  auth (`--app-id`, `--app-installation-id`,
  `--app-private-key-path`) with automatic token refresh. When it
  is configured that way (see the `github` entry in
  `~/.config/opencode/opencode.jsonc`), its tools authenticate as
  the bot with no per-call minting and no reliance on the model
  remembering this section — use those tools for GitHub actions.
  Raw `gh` with a minted `GH_TOKEN` remains the fallback/manual path.
