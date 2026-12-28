// pr-feedback core: host-agnostic GitHub PR watch engine.
//
// Everything OpenCode-specific used to live here; the engine now
// takes its host integration (how to prompt a session, where to
// persist armed watches, how to log) as injected callbacks, and
// each harness ships a thin adapter:
//
//   opencode/pr-feedback.js   OpenCode plugin (ctx.session.prompt)
//   copilot/extension.mjs     Copilot CLI/App extension (session.send)
//   daemon.mjs                standalone daemon (inbox file for hooks)
//
// Polling uses the p3rtang-agent GitHub App installation token
// (minted in-process from ~/.config/llm-agent/app.env +
// github-app.pem; see ../../tools/github-app-token). The webhook
// receiver's flag file is also watched, so tunnel deliveries wake
// the check in ~1s; the poll interval is the fallback.
import { createSign } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const HOME = homedir()
export const APP_ENV_FILE =
  process.env.GH_APP_ENV_FILE || join(HOME, ".config/llm-agent/app.env")
export const PEM_FILE =
  process.env.GH_APP_PEM || join(HOME, ".config/llm-agent/github-app.pem")
export const FLAG_FILE =
  process.env.PR_FEEDBACK_FLAG || "/tmp/opencode/pr-feedback-new"
export const POLL_MS = Number(process.env.PR_FEEDBACK_POLL_MS || 45000)
export const STATE_DIR =
  process.env.PR_FEEDBACK_STATE_DIR ||
  join(HOME, ".local/state/llm-editor-plugins")

function readAppEnv() {
  const env = { ...process.env }
  try {
    for (const line of readFileSync(APP_ENV_FILE, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)=(.*)$/)
      if (m && !env[m[1]]) env[m[1]] = m[2].trim()
    }
  } catch {}
  return env
}

function b64url(input) {
  return Buffer.from(input).toString("base64url")
}

// Mint (and cache) a GitHub App installation token. Returns null on
// any failure; callers fall back to unauthenticated reads, which is
// fine for polling public PRs.
let cachedToken = null
export async function mintToken() {
  const now = Date.now()
  if (cachedToken && cachedToken.expiresAt > now + 60000) {
    return cachedToken.token
  }
  try {
    const env = readAppEnv()
    const appId = env.GH_APP_ID
    const installId = env.GH_APP_INSTALL_ID
    if (!appId || !installId) return null
    const pem = readFileSync(env.GH_APP_PEM || PEM_FILE, "utf8")
    const iat = Math.floor(now / 1000) - 60
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))
    const payload = b64url(JSON.stringify({ iat, exp: iat + 600, iss: appId }))
    const signer = createSign("RSA-SHA256")
    signer.update(`${header}.${payload}`)
    const jwt = `${header}.${payload}.${signer.sign(pem).toString("base64url")}`
    const res = await fetch(
      `https://api.github.com/app/installations/${installId}/access_tokens`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: "application/vnd.github+json",
        },
      },
    )
    if (!res.ok) return null
    const data = await res.json()
    cachedToken = { token: data.token, expiresAt: Date.parse(data.expires_at) }
    return cachedToken.token
  } catch {
    return null
  }
}

export async function ghGet(path) {
  const token = await mintToken()
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  })
  if (!res.ok) throw new Error(`GitHub ${res.status} on ${path}`)
  return res.json()
}

function maxTime(items, field) {
  let max = ""
  for (const item of items) {
    const t = item[field]
    if (t && t > max) max = t
  }
  return max
}

// Fetch all three feedback endpoints; return items newer than base.
export async function fetchNew(repo, pr, base) {
  const found = []
  const checks = [
    {
      label: "issue comment",
      path: `/repos/${repo}/issues/${pr}/comments`,
      field: "created_at",
      base: base.issue,
      url: (i) => i.html_url,
      user: (i) => i.user?.login,
      body: (i) => i.body || "",
    },
    {
      label: "review comment",
      path: `/repos/${repo}/pulls/${pr}/comments`,
      field: "created_at",
      base: base.reviewComments,
      url: (i) => i.html_url,
      user: (i) => i.user?.login,
      body: (i) => i.body || "",
    },
    {
      label: "review",
      path: `/repos/${repo}/pulls/${pr}/reviews`,
      field: "submitted_at",
      base: base.reviews,
      url: (i) => i.html_url,
      user: (i) => i.user?.login,
      body: (i) => i.body || "",
    },
  ]
  for (const check of checks) {
    const items = await ghGet(check.path)
    for (const item of items) {
      const t = item[check.field]
      if (t && t > (check.base || "")) {
        found.push(
          `- ${check.label} by ${check.user(item)} at ${t}: ${check.url(item)}\n  ${(check.body(item) || "").slice(0, 500)}`,
        )
      }
    }
  }
  return found
}

export async function fetchBaseline(repo, pr) {
  const [issue, reviewComments, reviews] = await Promise.all([
    ghGet(`/repos/${repo}/issues/${pr}/comments`),
    ghGet(`/repos/${repo}/pulls/${pr}/comments`),
    ghGet(`/repos/${repo}/pulls/${pr}/reviews`),
  ])
  return {
    issue: maxTime(issue, "created_at"),
    reviewComments: maxTime(reviewComments, "created_at"),
    reviews: maxTime(reviews, "submitted_at"),
  }
}

export async function fetchPrInfo(repo, pr) {
  return ghGet(`/repos/${repo}/pulls/${pr}`)
}

// Baseline + closed check for arming; throws on fetch failure.
export async function armBaseline(repo, pr) {
  const [base, prInfo] = await Promise.all([
    fetchBaseline(repo, pr),
    fetchPrInfo(repo, pr),
  ])
  return { base, prInfo }
}

// Parse "owner/repo#59" or bare "59" (repo from the directory's git
// remote) into {repo, pr}.
export function parseWatchArg(text, directory) {
  const arg = String(text || "").trim().split(/\s+/)[0] || ""
  const hash = arg.match(/^(.+)#(\d+)$/)
  if (hash) return { repo: hash[1], pr: Number(hash[2]) }
  const bare = arg.match(/^(\d+)$/)
  if (!bare) return null
  try {
    const url = execFileSync("git", ["-C", directory, "remote", "get-url", "origin"], {
      encoding: "utf8",
    }).trim()
    const m = url.match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/)
    if (m) return { repo: `${m[1]}/${m[2]}`, pr: Number(bare[1]) }
  } catch {}
  return null
}

// The prompt delivered to a session (or written to the inbox for
// hook-based harnesses) when new feedback lands.
export function formatNotification(repo, pr, found) {
  return [
    `New GitHub PR feedback on ${repo}#${pr}:`,
    ...found,
    ``,
    `Fetch the full review thread and address each item. Reply as p3rtang-agent[bot] via the GitHub MCP tools (they authenticate as the app; never bare personal gh). If using raw gh, mint GH_TOKEN via ~/.config/llm-agent/app.env + tools/github-app-token/mint-token.sh. See the llm-editor-plugins AGENTS.md for the canonical bot rules.`,
  ].join("\n")
}

// The watch engine. Host integration is injected:
//
//   onNotify(watch, text)  deliver `text` to the armed session
//                          (default for watches armed without one)
//   onLog(message)         diagnostics (default: console.log)
//   loadState()/saveState(entries)
//                          persist armed watches; entries are
//                          {repo, pr, base, data} where `data` is an
//                          opaque host blob (e.g. OpenCode sessionID)
//   notifyForEntry(entry)  rebuild a watch's notify fn on restore
//   flagFile / pollMs      wakeup flag + poll interval overrides
//
// A watch may also carry its own notify fn (per-arm closure); it
// wins over onNotify. `data` round-trips through persistence.
export class WatchEngine {
  constructor(opts = {}) {
    this.onNotify = opts.onNotify || null
    this.onLog = opts.onLog || (async (m) => console.log(`[pr-feedback] ${m}`))
    this.loadState = opts.loadState || (async () => [])
    this.saveState = opts.saveState || (async () => {})
    this.notifyForEntry = opts.notifyForEntry || null
    this.flagFile = opts.flagFile || FLAG_FILE
    this.pollMs = opts.pollMs || POLL_MS
    this.watches = new Map()
  }

  async log(message) {
    try {
      await this.onLog(message)
    } catch {}
  }

  async persist() {
    const entries = [...this.watches.values()].map((w) => ({
      repo: w.repo,
      pr: w.pr,
      base: w.base,
      data: w.data,
    }))
    try {
      await this.saveState(entries)
    } catch {}
  }

  stopWatch(key) {
    const watch = this.watches.get(key)
    if (!watch) return false
    clearInterval(watch.timer)
    clearInterval(watch.flagTimer)
    this.watches.delete(key)
    void this.persist()
    return true
  }

  armWatch(watch) {
    let consumedFlag = 0
    try {
      consumedFlag = statSync(this.flagFile).mtimeMs
    } catch {}
    watch.timer = setInterval(() => this.check(watch), this.pollMs)
    watch.timer.unref?.()
    watch.flagTimer = setInterval(() => {
      try {
        const mtime = statSync(this.flagFile).mtimeMs
        if (mtime !== consumedFlag) {
          consumedFlag = mtime
          this.check(watch)
        }
      } catch {}
    }, 1000)
    watch.flagTimer.unref?.()
    this.watches.set(`${watch.repo}#${watch.pr}`, watch)
  }

  async check(watch) {
    const key = `${watch.repo}#${watch.pr}`
    try {
      // Terminate on merge/close: a closed PR gets no more feedback
      // worth waking for. The webhook flag usually beats this poll
      // to it; the state check is the fallback when it doesn't.
      const prInfo = await fetchPrInfo(watch.repo, watch.pr)
      const found = await fetchNew(watch.repo, watch.pr, watch.base)
      if (found.length > 0) {
        this.stopWatch(key)
        const text = formatNotification(watch.repo, watch.pr, found)
        const notify = watch.notify || this.onNotify
        if (notify) await notify(watch, text, found)
        await this.log(`notified about ${key} (${found.length} new item(s))`)
        return true
      }
      if (prInfo.state === "closed") {
        this.stopWatch(key)
        await this.log(
          `watch stopped: ${key} is closed${prInfo.merged ? " (merged)" : ""}`,
        )
        return true
      }
    } catch (err) {
      await this.log(`check failed for ${key}: ${err.message}`)
    }
    return false
  }

  // Arm a watch. `notify` (optional) is this watch's delivery fn;
  // `data` is an opaque blob persisted with the watch (e.g. a
  // sessionID for OpenCode restore). Returns a human result string.
  async startWatch(repo, pr, notify = null, data = undefined) {
    const key = `${repo}#${pr}`
    if (this.watches.has(key)) return `${key} is already being watched`
    let armed
    try {
      armed = await armBaseline(repo, pr)
    } catch {
      return `cannot watch ${key}: failed to fetch PR state/baseline from GitHub`
    }
    if (armed.prInfo?.state === "closed") {
      return `${key} is already closed${armed.prInfo.merged ? " (merged)" : ""}; not watching`
    }
    const watch = {
      repo,
      pr,
      base: armed.base,
      notify,
      data,
      timer: null,
      flagTimer: null,
    }
    this.armWatch(watch)
    await this.persist()
    await this.log(`watching ${key}`)
    return `watching ${key} for new feedback (poll ${this.pollMs}ms + webhook flag ${this.flagFile}); this session will be prompted automatically when feedback lands`
  }

  // Reconcile in-memory watches with persisted state: arm entries
  // not yet armed, drop entries removed externally. Used by
  // restore() at startup and by long-lived hosts (the daemon)
  // whose state file is written by other processes.
  async syncState() {
    let entries = []
    try {
      entries = (await this.loadState()) || []
    } catch {}
    const wanted = new Set()
    for (const entry of entries) {
      const key = `${entry?.repo}#${entry?.pr}`
      if (!entry?.repo || !entry?.pr || !entry?.base) continue
      wanted.add(key)
      if (!this.watches.has(key)) {
        this.armWatch({
          repo: entry.repo,
          pr: entry.pr,
          base: entry.base,
          data: entry.data,
          notify: this.notifyForEntry?.(entry) || null,
          timer: null,
          flagTimer: null,
        })
        await this.log(`restored watch ${key}`)
      }
    }
    for (const key of [...this.watches.keys()]) {
      if (!wanted.has(key)) {
        const watch = this.watches.get(key)
        clearInterval(watch.timer)
        clearInterval(watch.flagTimer)
        this.watches.delete(key)
      }
    }
  }

  async restore() {
    await this.syncState()
  }

  // Clear timers without touching persisted state (host reload:
  // the next instance restores from loadState()).
  dispose() {
    for (const watch of this.watches.values()) {
      clearInterval(watch.timer)
      clearInterval(watch.flagTimer)
    }
    this.watches.clear()
  }
}
