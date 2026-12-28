---
name: watch-pr
description: Watch a GitHub PR for new review/comment feedback and be woken automatically when it lands (one-shot). Use when the user asks to watch/monitor a PR, or after opening/pushing a PR whose review you should respond to.
---

# Watch a PR for feedback

Arm a watch with the pr-feedback daemon; when new feedback lands,
the notification is delivered into this session by the plugin's
hooks (`sessionStart` injects it as additional context, `agentStop`
forces one more turn with it).

## Arm

```sh
node "${PR_FEEDBACK_DAEMON_BIN:-$HOME/projects/llm-editor-plugins/plugins/pr-feedback/daemon.mjs}" \
  arm <owner/repo#number|number>
```

- Run it with the workspace as cwd when using a bare number.
- The daemon auto-starts detached on first arm (log:
  `~/.local/state/llm-editor-plugins/pr-feedbackd.log`); to run it
  under systemd instead, use the unit in the plugin's `deploy/`
  directory and the daemon picks the same state file up.
- One-shot: the watch removes itself after delivering feedback, or
  silently when the PR closes/merges. Re-arm to watch again.

## Unwatch / list

```sh
node .../daemon.mjs unwatch <target>
node .../daemon.mjs list
```

## When feedback arrives anyway

If a prompt begins with "New GitHub PR feedback on …", fetch the
full review thread and address each item. Reply as
`p3rtang-agent[bot]` via the GitHub MCP tools (app auth) — never
bare personal `gh`; if using raw `gh`, mint `GH_TOKEN` via
`~/.config/llm-agent/app.env` +
`~/projects/llm-editor-plugins/tools/github-app-token/mint-token.sh`.
See that repo's `AGENTS.md` for the canonical rules.

Fallback without the daemon: run `watch.sh <owner/repo> <pr>` from
the plugin directory as a background shell command; its exit
wakes the session with the new items on stdout.
