// pr-feedback: Muse CLI / Copilot App extension adapter
// (thin host glue over ../core.mjs).
//
// Install (see ../install.sh): copy this file + the real core.mjs
// into ~/.copilot/extensions/pr-feedback/, then start Copilot with
// experimental features on:
//
//   copilot --experimental
//   /watchpr P3rtang/org-mcp#59        (slash command)
//   pr_feedback_watch tool             (agent-callable)
//
// The extension joins the session via the bundled SDK
// (@github/copilot-sdk/extension) and delivers feedback with
// session.send({prompt}), the Copilot equivalent of OpenCode's
// ctx.session.prompt. Requires --experimental (extensions are an
// experimental Copilot CLI feature); the same extension directory
// is loaded by the GitHub Copilot app.
import { joinSession } from "@github/copilot-sdk/extension"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  STATE_DIR,
  WatchEngine,
  parseWatchArg,
} from "./core.mjs"

// Copilot extension processes reload on /clear and session
// replacement, so watches persist in a file store (separate from
// the daemon's, to avoid double delivery when both are armed).
const STATE_FILE =
  process.env.PR_FEEDBACK_COPILOT_STATE ||
  join(STATE_DIR, "pr-feedback-watches-copilot.json")

function loadFileState() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"))
    return Array.isArray(parsed?.watches) ? parsed.watches : []
  } catch {
    return []
  }
}

function saveFileState(entries) {
  mkdirSync(join(STATE_FILE, ".."), { recursive: true })
  const tmp = `${STATE_FILE}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify({ watches: entries }, null, 2))
  renameSync(tmp, STATE_FILE)
}

let session = null

const engine = new WatchEngine({
  onLog: async (message) => {
    console.log(`[pr-feedback] ${message}`)
    try {
      await session?.log(`pr-feedback: ${message}`, { ephemeral: true })
    } catch {}
  },
  loadState: async () => loadFileState(),
  saveState: async (entries) => saveFileState(entries),
  // Restored watches deliver into the session this process joined.
  notifyForEntry: () => async (_watch, text) => {
    await session?.send({ prompt: text })
  },
})

const notifyThisSession = async (_watch, text) => {
  await session.send({ prompt: text })
}

async function arm(repo, pr) {
  return engine.startWatch(repo, pr, notifyThisSession)
}

const tools = [
  {
    name: "pr_feedback_watch",
    description:
      "Arm a watcher for new GitHub PR reviews/comments. When feedback lands, this session is prompted automatically with the new items (one-shot: the watch stops after firing).",
    defer: "never",
    skipPermission: true,
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/repo, e.g. P3rtang/org-mcp" },
        pr: { type: "integer", description: "Pull request number" },
      },
      required: ["repo", "pr"],
      additionalProperties: false,
    },
    handler: async (args) => arm(args.repo, args.pr),
  },
  {
    name: "pr_feedback_unwatch",
    description: "Stop an armed pr_feedback_watch watcher for a PR.",
    defer: "never",
    skipPermission: true,
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/repo" },
        pr: { type: "integer", description: "Pull request number" },
      },
      required: ["repo", "pr"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const key = `${args.repo}#${args.pr}`
      return engine.stopWatch(key)
        ? `stopped watching ${key}`
        : `${key} was not being watched`
    },
  },
]

const commands = [
  {
    name: "watchpr",
    description:
      "Watch a GitHub PR (#number or owner/repo#number) for feedback and wake this session when it lands",
    handler: async (ctx) => {
      const parsed = parseWatchArg(ctx.args, process.cwd())
      const text = parsed
        ? await arm(parsed.repo, parsed.pr)
        : `could not parse PR from "${ctx.args || ""}" — use /watchpr <owner/repo#number|number>`
      await session.log(text)
    },
  },
  {
    name: "unwatchpr",
    description: "Stop a PR watch armed with /watchpr",
    handler: async (ctx) => {
      const parsed = parseWatchArg(ctx.args, process.cwd())
      const text = !parsed
        ? `could not parse PR from "${ctx.args || ""}" — use /unwatchpr <owner/repo#number|number>`
        : engine.stopWatch(`${parsed.repo}#${parsed.pr}`)
          ? `stopped watching ${parsed.repo}#${parsed.pr}`
          : `${parsed.repo}#${parsed.pr} was not being watched`
      await session.log(text)
    },
  },
]

// Installed CLI 1.0.x takes flat tools/commands arrays (verified
// against the bundled SDK types + a live probe). Newer SDKs nest
// them under tools.definitions / commands.definitions; retry in
// that shape only if the flat registration throws.
try {
  session = await joinSession({ tools, commands })
} catch {
  session = await joinSession({
    tools: { definitions: tools },
    commands: { definitions: commands },
  })
}

// Restore watches persisted before a reload/clear.
await engine.restore()
await session.log("pr-feedback extension loaded; /watchpr arms a PR watch")
