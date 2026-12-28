# llm-editor-plugins

Plugins and small tools for LLM-assisted editors (OpenCode, Copilot
CLI/app, and VS Code today; Zed as a stretch via ACP external
agents). This repo is intentionally separate from tool-specific
servers such as org-mcp: plugins here watch, notify, and bridge
between the editor/agent and external systems, rather than serving
domain data.

## Plugins

| Plugin | What it does |
|---|---|
| [pr-feedback](plugins/pr-feedback/) | Watch a GitHub PR for new reviews/comments and wake the agent session as soon as feedback lands. One shared watch engine with adapters per harness: OpenCode plugin, Copilot CLI/App extension, VS Code Agent Plugin (+ daemon inbox), standalone `watch.sh` fallback |

More plugins will land here as they are extracted or written —
each gets a directory under `plugins/` with its own README,
entry point, and install notes.

## Tools

| Tool | What it does |
|---|---|
| [github-app-token](tools/github-app-token/) | Mint GitHub App installation tokens so agent comments/pushes are authored by the app bot, not the repo owner |

## Conventions

- One directory per plugin under `plugins/<name>/`.
- Every plugin README states: purpose, how it hooks into the host
  editor/agent, configuration, and failure behavior (degrade
  gracefully, never crash the host).
- Editor-specific glue lives in the plugin directory; shared logic
  (e.g. polling/waiting primitives) stays host-agnostic where possible.
