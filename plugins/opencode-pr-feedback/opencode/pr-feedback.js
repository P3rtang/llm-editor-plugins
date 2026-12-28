// pr-feedback: OpenCode V2 plugin that watches a GitHub PR for new
// reviews/comments and prompts the agent session the moment feedback
// lands — no hand-run background shell script needed.
//
// Usage once installed (this file in ~/.config/opencode/plugins/):
//   /watchpr P3rtang/org-mcp#59     (or /watchpr 59 in that repo)
// or ask the agent to call the pr_feedback_watch tool directly.
//
// Polling uses the p3rtang-agent GitHub App installation token
// (minted in-process from ~/.config/llm-agent/app.env +
// github-app.pem; see ../../../tools/github-app-token). The webhook
// receiver's flag file is also watched, so tunnel deliveries wake
// the check in ~1s; the poll interval is the fallback.
import { createSign } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

// NOTE: no Plugin.define() wrapper — in this runtime it returns an
// Effect object the promise loader then tries to call as a function.
// A plain {id, setup} default export is the working shape.

const HOME = homedir()
const APP_ENV_FILE =
  process.env.GH_APP_ENV_FILE || join(HOME, ".config/llm-agent/app.env")
const PEM_FILE =
  process.env.GH_APP_PEM || join(HOME, ".config/llm-agent/github-app.pem")
const FLAG_FILE =
  process.env.PR_FEEDBACK_FLAG || "/tmp/opencode/pr-feedback-new"
const POLL_MS = Number(process.env.PR_FEEDBACK_POLL_MS || 45000)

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
async function mintToken() {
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

async function ghGet(path) {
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
async function fetchNew(repo, pr, base) {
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

async function fetchBaseline(repo, pr) {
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

// Parse "owner/repo#59" or bare "59" (repo from the directory's git
// remote) into {repo, pr}.
function parseWatchArg(text, directory) {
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

async function setup(ctx) {
  const watches = new Map()
  let lastSessionID = null
  const locationDir = ctx.location?.directory

  async function log(message) {
    // V2 ctx.app is just {name, version, channel} — no log method.
    // console output lands in the server log.
    console.log(`[pr-feedback] ${message}`)
  }

  // Persist armed watches in plugin storage. Setup re-runs on every
  // hot reload (and process restart restores from storage), which
  // disposes the previous instance's timers — without this, an
  // armed watch silently vanishes on reload and never fires.
  const STATE_KEY = "watches"
  async function loadState() {
    try {
      const value = await ctx.storage?.get?.(STATE_KEY)
      return Array.isArray(value) ? value : []
    } catch {
      return []
    }
  }
  async function saveState() {
    try {
      const entries = [...watches.values()].map((w) => ({
        repo: w.repo,
        pr: w.pr,
        sessionID: w.sessionID,
        base: w.base,
      }))
      await ctx.storage?.set?.(STATE_KEY, entries)
    } catch {}
  }

  async function notify(watch, found) {
    const { repo, pr } = watch
    const text = [
      `New GitHub PR feedback on ${repo}#${pr}:`,
      ...found,
      ``,
      `Fetch the full review thread and address each item. Reply as p3rtang-agent[bot] via the GitHub MCP tools (they authenticate as the app; never bare personal gh). If using raw gh, mint GH_TOKEN via ~/.config/llm-agent/app.env + tools/github-app-token/mint-token.sh. See ~/.config/opencode/AGENTS.md.`,
    ].join("\n")
    await ctx.session.prompt({ sessionID: watch.sessionID, text, delivery: "steer" })
    await log(`notified session ${watch.sessionID} about ${repo}#${pr}`)
  }

  function stopWatch(key) {
    const watch = watches.get(key)
    if (!watch) return false
    clearInterval(watch.timer)
    clearInterval(watch.flagTimer)
    watches.delete(key)
    void saveState()
    return true
  }

  function armWatch(watch) {
    let consumedFlag = 0
    try {
      consumedFlag = statSync(FLAG_FILE).mtimeMs
    } catch {}
    watch.timer = setInterval(() => check(watch), POLL_MS)
    watch.timer.unref?.()
    watch.flagTimer = setInterval(() => {
      try {
        const mtime = statSync(FLAG_FILE).mtimeMs
        if (mtime !== consumedFlag) {
          consumedFlag = mtime
          check(watch)
        }
      } catch {}
    }, 1000)
    watch.flagTimer.unref?.()
    watches.set(`${watch.repo}#${watch.pr}`, watch)
  }

  async function check(watch) {
    const key = `${watch.repo}#${watch.pr}`
    try {
      // Terminate on merge/close: a closed PR gets no more feedback
      // worth waking for. The webhook flag usually beats this poll
      // to it; the state check is the fallback when it doesn't.
      const prInfo = await ghGet(`/repos/${watch.repo}/pulls/${watch.pr}`)
      const found = await fetchNew(watch.repo, watch.pr, watch.base)
      if (found.length > 0) {
        stopWatch(key)
        await notify(watch, found)
        return true
      }
      if (prInfo.state === "closed") {
        stopWatch(key)
        await log(
          `watch stopped: ${key} is closed${prInfo.merged ? " (merged)" : ""}`,
        )
        return true
      }
    } catch (err) {
      await log(`check failed for ${key}: ${err.message}`)
    }
    return false
  }

  async function startWatch(repo, pr, sessionID) {
    const key = `${repo}#${pr}`
    if (watches.has(key)) return `${key} is already being watched`
    if (!sessionID) sessionID = lastSessionID
    if (!sessionID) {
      return `cannot watch ${key}: no session known yet (call from within a session, or use /watchpr)`
    }
    const [base, prInfo] = await Promise.all([
      fetchBaseline(repo, pr),
      ghGet(`/repos/${repo}/pulls/${pr}`),
    ]).catch(() => [null, null])
    if (!base) return `cannot watch ${key}: failed to fetch PR state/baseline from GitHub`
    if (prInfo?.state === "closed") {
      return `${key} is already closed${prInfo.merged ? " (merged)" : ""}; not watching`
    }
    const watch = { repo, pr, base, sessionID, timer: null, flagTimer: null }
    armWatch(watch)
    await saveState()
    await log(`watching ${key} for session ${sessionID}`)
    return `watching ${key} for new feedback (poll ${POLL_MS}ms + webhook flag ${FLAG_FILE}); this session will be prompted automatically when feedback lands`
  }

  // Restore watches persisted by a previous plugin instance.
  for (const saved of await loadState()) {
    const key = `${saved?.repo}#${saved?.pr}`
    if (saved?.repo && saved?.pr && saved?.sessionID && saved?.base && !watches.has(key)) {
      armWatch({
        repo: saved.repo,
        pr: saved.pr,
        base: saved.base,
        sessionID: saved.sessionID,
        timer: null,
        flagTimer: null,
      })
      await log(`restored watch ${key} for session ${saved.sessionID}`)
    }
  }

  // Track the latest session as a fallback prompt target.
  try {
    await ctx.session.hook?.("prompt", (event) => {
      if (event.sessionID) lastSessionID = event.sessionID
    })
  } catch {}
  ;(async () => {
    try {
      for await (const event of ctx.event.subscribe()) {
        if (event.type === "session.created") {
          lastSessionID = event.properties?.info?.id || lastSessionID
        }
      }
    } catch {}
  })()

  await ctx.tool.transform((editor) => {
    editor.add({
      name: "pr_feedback_watch",
      description:
        "Arm a watcher for new GitHub PR reviews/comments. When feedback lands, this session is prompted automatically with the new items (one-shot: the watch stops after firing). Prefer this over hand-starting watch.sh.",
      input: {
        type: "object",
        properties: {
          repo: { type: "string", description: "owner/repo, e.g. P3rtang/org-mcp" },
          pr: { type: "integer", description: "Pull request number" },
        },
        required: ["repo", "pr"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        if (context?.sessionID) lastSessionID = context.sessionID
        const text = await startWatch(input.repo, input.pr, context?.sessionID)
        return { content: [{ type: "text", text }] }
      },
    })
    editor.add({
      name: "pr_feedback_unwatch",
      description: "Stop an armed pr_feedback_watch watcher for a PR.",
      input: {
        type: "object",
        properties: {
          repo: { type: "string", description: "owner/repo" },
          pr: { type: "integer", description: "Pull request number" },
        },
        required: ["repo", "pr"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const key = `${input.repo}#${input.pr}`
        const text = stopWatch(key) ? `stopped watching ${key}` : `${key} was not being watched`
        return { content: [{ type: "text", text }] }
      },
    })
  })

  await ctx.command.transform((editor) => {
    editor.add({
      name: "watchpr",
      description: "Watch a GitHub PR (#number or owner/repo#number) for feedback and wake this session when it lands",
      execute: async ({ sessionID, prompt, delivery }) => {
        const parsed = parseWatchArg(prompt?.text, locationDir)
        const text = parsed
          ? await startWatch(parsed.repo, parsed.pr, sessionID)
          : `could not parse PR from "${prompt?.text || ""}" — use /watchpr <owner/repo#number|number>`
        await ctx.session.prompt({ sessionID, text, delivery: delivery || "steer" })
      },
    })
  })

  return () => {
    for (const key of [...watches.keys()]) stopWatch(key)
  }
}

export { setup }
export default {
  id: "pr-feedback",
  setup,
}
