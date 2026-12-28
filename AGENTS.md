# Agent notes — llm-editor-plugins

Plugins/tools for LLM-assisted editors. Conventions in `README.md`.

## GitHub bot identity

Agent-authored GitHub actions (comments, review replies, pushes)
must use the `p3rtang-agent[bot]` GitHub App, never the owner's
personal `gh` auth. Canonical instructions (minting, rules, secrets
handling):
[`tools/github-app-token/README.md`](tools/github-app-token/README.md) § "For agents".
