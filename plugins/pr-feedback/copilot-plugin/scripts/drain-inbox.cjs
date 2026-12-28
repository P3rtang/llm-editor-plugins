// drain-inbox: Copilot harness hook that delivers pending
// pr-feedback daemon notifications into the agent session.
//
// Registered (see ../copilot-plugin/com.github.copilot/hooks/
// hooks.json) for:
//   sessionStart  -> {additionalContext} with drained texts
//   agentStop     -> {decision:"block", reason} forcing one more
//                    turn that sees the drained texts, so an idle
//                    finished turn wakes up with the feedback
//
// Only entries for the workspace's git remote repo are drained;
// entries for other repos stay queued for their own sessions.
// Never fails the hook: any error -> {} on stdout, note on stderr.
//
// Env: PR_FEEDBACK_HOOK_EVENT=sessionStart|agentStop (optional;
// auto-detected from the payload when unset),
//      PR_FEEDBACK_INBOX (default
//      ~/.local/state/llm-editor-plugins/pr-feedback-inbox.json)
"use strict"

const { execFileSync } = require("node:child_process")
const {
  readFileSync,
  renameSync,
  writeFileSync,
} = require("node:fs")
const { homedir } = require("node:os")
const { dirname, join } = require("node:path")

const INBOX_FILE =
  process.env.PR_FEEDBACK_INBOX ||
  join(homedir(), ".local/state/llm-editor-plugins/pr-feedback-inbox.json")

function repoFromCwd(cwd) {
  try {
    const url = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
      encoding: "utf8",
    }).trim()
    const m = url.match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/)
    return m ? `${m[1]}/${m[2]}` : null
  } catch {
    return null
  }
}

function readInbox() {
  try {
    const parsed = JSON.parse(readFileSync(INBOX_FILE, "utf8"))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeInbox(entries) {
  const tmp = `${INBOX_FILE}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(entries, null, 2))
  renameSync(tmp, INBOX_FILE)
}

function main() {
  const payload = JSON.parse(readFileSync(0, "utf8") || "{}")
  const cwd = payload.cwd || process.cwd()

  let event = process.env.PR_FEEDBACK_HOOK_EVENT || ""
  if (!event) {
    event =
      payload.stop_reason !== undefined || payload.stopReason !== undefined
        ? "agentStop"
        : "sessionStart"
  }

  const repo = repoFromCwd(cwd)
  if (!repo) return

  const inbox = readInbox()
  const mine = inbox.filter((e) => e && e.repo === repo && typeof e.text === "string" && e.text)
  if (!mine.length) return

  const rest = inbox.filter((e) => !mine.includes(e))
  writeInbox(rest)

  const text = mine.map((e) => e.text).join("\n\n---\n\n")
  if (event === "agentStop") {
    process.stdout.write(JSON.stringify({ decision: "block", reason: text }))
  } else {
    process.stdout.write(JSON.stringify({ additionalContext: text }))
  }
}

try {
  main()
} catch (err) {
  process.stderr.write(`drain-inbox: ${err.message}\n`)
  process.stdout.write("{}")
}
