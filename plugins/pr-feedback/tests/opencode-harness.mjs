// Fake-ctx harness for the bundled OpenCode plugin.
// Usage: node opencode-harness.mjs <bundled-pr-feedback.js>
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const pluginPath = process.argv[2]
if (!pluginPath) {
  console.error("usage: opencode-harness.mjs <bundled-plugin.js>")
  process.exit(2)
}

const dir = mkdtempSync(join(tmpdir(), "prfb-oc-"))
const flag = join(dir, "flag")
process.env.PR_FEEDBACK_FLAG = flag
process.env.PR_FEEDBACK_POLL_MS = "200"
writeFileSync(flag, "")

let prState = "open"
let reviewComments = [
  {
    user: { login: "P3rtang" },
    created_at: "2026-01-01T00:00:00Z",
    html_url: "https://example.invalid/r1",
    body: "old comment",
  },
]
const ok = (data) => ({ ok: true, status: 200, json: async () => data })
globalThis.fetch = async (url) => {
  const u = String(url)
  if (u.includes("/access_tokens")) return { ok: false, status: 401, json: async () => ({}) }
  if (u.endsWith("/pulls/59")) return ok({ state: prState, merged: prState === "closed" })
  if (u.includes("/issues/59/comments")) return ok([])
  if (u.includes("/pulls/59/comments")) return ok(reviewComments)
  if (u.includes("/pulls/59/reviews")) return ok([])
  return ok([])
}

const prompts = []
const tools = []
const commands = []
const storage = new Map()
const ctx = {
  location: { directory: process.cwd() },
  storage: {
    get: async (k) => storage.get(k),
    set: async (k, v) => storage.set(k, v),
  },
  session: {
    prompt: async ({ sessionID, text }) => prompts.push({ sessionID, text }),
    hook: async () => {},
  },
  event: {
    subscribe: async function* () {},
  },
  tool: { transform: async (fn) => fn({ add: (t) => tools.push(t) }) },
  command: { transform: async (fn) => fn({ add: (c) => commands.push(c) }) },
}

const plugin = (await import(pathToFileURL(pluginPath).href)).default
console.log("plugin id:", plugin.id)
const dispose = await plugin.setup(ctx)
console.log("tools:", tools.map((t) => t.name).join(","), "| commands:", commands.map((c) => c.name).join(","))

const watchTool = tools.find((t) => t.name === "pr_feedback_watch")
const unwatchTool = tools.find((t) => t.name === "pr_feedback_unwatch")

const armResult = await watchTool.execute(
  { repo: "P3rtang/org-mcp", pr: 59 },
  { sessionID: "ses_test" },
)
console.log("arm:", armResult.content[0].text)

// New feedback lands; webhook flag wakes the check.
reviewComments = [
  ...reviewComments,
  {
    user: { login: "P3rtang" },
    created_at: "2026-02-01T00:00:00Z",
    html_url: "https://example.invalid/r2",
    body: "please fix this",
  },
]
writeFileSync(flag, "x")
await new Promise((r) => setTimeout(r, 1200))

const text = prompts[0]?.text || ""
console.log("prompted session:", prompts[0]?.sessionID)
console.log("prompt mentions new comment:", text.includes("please fix this"))
console.log("prompt mentions bot:", text.includes("p3rtang-agent[bot]"))

// Merge-stop scenario: re-arm, then close the PR.
await watchTool.execute({ repo: "P3rtang/org-mcp", pr: 59 }, { sessionID: "ses_test" })
prState = "closed"
await new Promise((r) => setTimeout(r, 900))
const stopResult = await unwatchTool.execute({ repo: "P3rtang/org-mcp", pr: 59 })
console.log("after close, unwatch says:", stopResult.content[0].text)

const pass =
  text.includes("please fix this") &&
  text.includes("p3rtang-agent[bot]") &&
  stopResult.content[0].text.includes("was not being watched")
console.log(pass ? "PASS" : "FAIL")
dispose?.()
process.exit(pass ? 0 : 1)
