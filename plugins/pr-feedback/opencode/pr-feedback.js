// pr-feedback: OpenCode adapter (thin host glue over ../core.mjs).
//
// Usage once installed (bundled single file in
// ~/.config/opencode/plugins/, see ../install.sh):
//   /watchpr P3rtang/org-mcp#59     (or /watchpr 59 in that repo)
// or ask the agent to call the pr_feedback_watch tool directly.
//
// NOTE: no Plugin.define() wrapper — in this runtime it returns an
// Effect object the promise loader then tries to call as a function.
// A plain {id, setup} default export is the working shape.
import { WatchEngine, parseWatchArg } from "../core.mjs"

async function setup(ctx) {
  const locationDir = ctx.location?.directory
  let lastSessionID = null

  const engine = new WatchEngine({
    onLog: async (message) => {
      // V2 ctx.app is just {name, version, channel} — no log method.
      // console output lands in the server log.
      console.log(`[pr-feedback] ${message}`)
    },
    // Persist armed watches in plugin storage. Setup re-runs on every
    // hot reload (and process restart restores from storage), which
    // disposes the previous instance's timers — without this, an
    // armed watch silently vanishes on reload and never fires.
    loadState: async () => {
      try {
        const value = await ctx.storage?.get?.("watches")
        return Array.isArray(value) ? value : []
      } catch {
        return []
      }
    },
    saveState: async (entries) => {
      try {
        await ctx.storage?.set?.("watches", entries)
      } catch {}
    },
    notifyForEntry: (entry) => {
      const sessionID = entry.data?.sessionID
      if (!sessionID) return null
      return async (_watch, text) => {
        await ctx.session.prompt({ sessionID, text, delivery: "steer" })
      }
    },
  })

  const promptSession = async (sessionID, text) => {
    await ctx.session.prompt({ sessionID, text, delivery: "steer" })
  }

  // Restore watches persisted by a previous plugin instance.
  await engine.restore()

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
        const sessionID = context?.sessionID || lastSessionID
        const text = sessionID
          ? await engine.startWatch(
              input.repo,
              input.pr,
              async (_watch, notifyText) => promptSession(sessionID, notifyText),
              { sessionID },
            )
          : `cannot watch ${input.repo}#${input.pr}: no session known yet (call from within a session, or use /watchpr)`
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
        const text = engine.stopWatch(key)
          ? `stopped watching ${key}`
          : `${key} was not being watched`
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
          ? await engine.startWatch(
              parsed.repo,
              parsed.pr,
              async (_watch, notifyText) => promptSession(sessionID, notifyText),
              { sessionID },
            )
          : `could not parse PR from "${prompt?.text || ""}" — use /watchpr <owner/repo#number|number>`
        await ctx.session.prompt({ sessionID, text, delivery: delivery || "steer" })
      },
    })
  })

  return () => {
    // Timers only: persisted entries stay for the next instance's
    // restore() (a hot reload must not disarm watches).
    engine.dispose()
  }
}

export { setup }
export default {
  id: "pr-feedback",
  setup,
}
