# opencode-pr-feedback

Notify the agent immediately when new feedback lands on a GitHub PR,
instead of the human having to ping the session manually.

## Why not a webhook?

GitHub webhooks need a publicly reachable HTTPS endpoint, and agent
sessions are not webhook receivers. Bridging webhook → local listener
→ session prompt is possible (tunnel + signature verification +
OpenCode server API) but carries a security/ops surface out of
proportion to the benefit. Polling with `gh` every ~45s is
effectively immediate, needs no public exposure, and uses the
already-authenticated CLI.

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

## Plugin roadmap

Wrap this watcher in a real OpenCode plugin so starting a watch is a
command (`/watchpr 59`) instead of a hand-run background shell:

- plugin spawns `watch.sh` for the current repo/PR,
- on exit, toasts the user and prompts the active session with the
  new feedback summary (via the plugin client's session API),
- re-arms automatically if a new watch is requested after feedback
  was consumed.

Until then the shell watcher is the whole plugin.
