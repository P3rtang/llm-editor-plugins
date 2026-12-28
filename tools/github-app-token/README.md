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
