#!/usr/bin/env node
// pr-feedback daemon: standalone watch process for harnesses with
// no proactive prompt injection (VS Code Copilot harness, ...).
//
// The daemon polls armed PRs (same engine as the OpenCode plugin
// and Copilot extension) and, when feedback lands, appends the
// notification to an inbox file. Hook-based harnesses drain the
// inbox at lifecycle points (scripts/drain-inbox.cjs: sessionStart
// additionalContext, agentStop block) so the agent sees the
// feedback on its next turn. One-shot per watch, like the plugins.
//
// Usage:
//   daemon.mjs run                      foreground daemon (systemd)
//   daemon.mjs arm <owner/repo#n|n>     arm a watch (auto-starts
//                                       the daemon detached)
//   daemon.mjs unwatch <owner/repo#n|n>
//   daemon.mjs list
//
// State/inbox under ~/.local/state/llm-editor-plugins/ (env:
// PR_FEEDBACK_STATE_DIR, PR_FEEDBACK_STATE, PR_FEEDBACK_INBOX,
// PR_FEEDBACK_PID, PR_FEEDBACK_DAEMON_LOG).
import { spawn } from "node:child_process"
import {
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  STATE_DIR,
  WatchEngine,
  armBaseline,
  parseWatchArg,
} from "./core.mjs"

const STATE_FILE =
  process.env.PR_FEEDBACK_STATE || join(STATE_DIR, "pr-feedback-watches.json")
const INBOX_FILE =
  process.env.PR_FEEDBACK_INBOX || join(STATE_DIR, "pr-feedback-inbox.json")
const PID_FILE =
  process.env.PR_FEEDBACK_PID || join(STATE_DIR, "pr-feedbackd.pid")
const DAEMON_LOG =
  process.env.PR_FEEDBACK_DAEMON_LOG || join(STATE_DIR, "pr-feedbackd.log")
const SELF = fileURLToPath(import.meta.url)

function ensureDir(file) {
  mkdirSync(dirname(file), { recursive: true })
}

function loadStateFile() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"))
    return Array.isArray(parsed?.watches) ? parsed.watches : []
  } catch {
    return []
  }
}

function saveStateFile(entries) {
  ensureDir(STATE_FILE)
  const tmp = `${STATE_FILE}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify({ watches: entries }, null, 2))
  renameSync(tmp, STATE_FILE)
}

// Inbox: array of {repo, pr, text, found, ts}; drain-inbox.cjs
// removes entries it delivers. Read-modify-write is fine at this
// scale (single daemon writer; hooks drain between turns).
function appendInbox(entry) {
  let inbox = []
  try {
    const parsed = JSON.parse(readFileSync(INBOX_FILE, "utf8"))
    if (Array.isArray(parsed)) inbox = parsed
  } catch {}
  inbox.push(entry)
  ensureDir(INBOX_FILE)
  const tmp = `${INBOX_FILE}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(inbox, null, 2))
  renameSync(tmp, INBOX_FILE)
}

function daemonAlive() {
  try {
    const pid = Number(readFileSync(PID_FILE, "utf8").trim())
    if (!pid) return false
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function ensureDaemon() {
  if (daemonAlive()) return true
  try {
    ensureDir(DAEMON_LOG)
    const logFd = openSync(DAEMON_LOG, "a")
    const child = spawn(process.execPath, [SELF, "run"], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

async function runDaemon() {
  ensureDir(STATE_FILE)
  writeFileSync(PID_FILE, `${process.pid}\n`)
  const cleanup = () => {
    try {
      unlinkSync(PID_FILE)
    } catch {}
  }
  process.on("exit", cleanup)

  const engine = new WatchEngine({
    loadState: async () => loadStateFile(),
    saveState: async (entries) => saveStateFile(entries),
    onNotify: async (watch, text, found) => {
      appendInbox({
        repo: watch.repo,
        pr: watch.pr,
        text,
        found,
        ts: new Date().toISOString(),
      })
    },
  })
  await engine.restore()
  console.log(
    `[pr-feedbackd] running pid=${process.pid} watches=${engine.watches.size} state=${STATE_FILE} inbox=${INBOX_FILE}`,
  )

  // Pick up watches armed by other processes (state-file mtime).
  let consumedMtime = 0
  try {
    consumedMtime = statSync(STATE_FILE).mtimeMs
  } catch {}
  setInterval(async () => {
    try {
      const mtime = statSync(STATE_FILE).mtimeMs
      if (mtime !== consumedMtime) {
        consumedMtime = mtime
        await engine.syncState()
      }
    } catch {}
  }, 1000)

  // Stay in the foreground (systemd Type=simple); timers are
  // unref'd in the engine, this interval keeps the loop alive.
  setInterval(() => {}, 60000)
}

async function arm(args) {
  const parsed = parseWatchArg(args[0], process.cwd())
  if (!parsed) {
    console.error(`usage: daemon.mjs arm <owner/repo#number|number>`)
    process.exit(2)
  }
  const key = `${parsed.repo}#${parsed.pr}`
  const watches = loadStateFile()
  if (watches.some((w) => `${w.repo}#${w.pr}` === key)) {
    console.log(`${key} is already being watched`)
    return
  }
  let armed
  try {
    armed = await armBaseline(parsed.repo, parsed.pr)
  } catch {
    console.error(`cannot watch ${key}: failed to fetch PR state/baseline from GitHub`)
    process.exit(1)
  }
  if (armed.prInfo?.state === "closed") {
    console.log(
      `${key} is already closed${armed.prInfo.merged ? " (merged)" : ""}; not watching`,
    )
    return
  }
  watches.push({ repo: parsed.repo, pr: parsed.pr, base: armed.base })
  saveStateFile(watches)
  const started = ensureDaemon()
  console.log(
    `watching ${key} (daemon ${started ? "running" : "NOT started — run: node daemon.mjs run"}); feedback will land in ${INBOX_FILE} and be drained by harness hooks`,
  )
}

function unwatch(args) {
  const parsed = parseWatchArg(args[0], process.cwd())
  if (!parsed) {
    console.error(`usage: daemon.mjs unwatch <owner/repo#number|number>`)
    process.exit(2)
  }
  const key = `${parsed.repo}#${parsed.pr}`
  const watches = loadStateFile()
  const kept = watches.filter((w) => `${w.repo}#${w.pr}` !== key)
  if (kept.length === watches.length) {
    console.log(`${key} was not being watched`)
    return
  }
  saveStateFile(kept)
  console.log(`stopped watching ${key}`)
}

function list() {
  const watches = loadStateFile()
  if (!watches.length) {
    console.log(`no watches armed (state: ${STATE_FILE})`)
    return
  }
  for (const w of watches) console.log(`${w.repo}#${w.pr}`)
}

const [cmd, ...rest] = process.argv.slice(2)
try {
  if (!cmd || cmd === "run") await runDaemon()
  else if (cmd === "arm") await arm(rest)
  else if (cmd === "unwatch") unwatch(rest)
  else if (cmd === "list") list()
  else {
    console.error(`usage: daemon.mjs run|arm|unwatch|list`)
    process.exit(2)
  }
} catch (err) {
  console.error(`daemon.mjs: ${err.message}`)
  process.exit(1)
}
