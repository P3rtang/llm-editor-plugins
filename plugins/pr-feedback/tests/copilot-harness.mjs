// Fake-SDK harness for the Copilot extension adapter. Builds the
// installed layout (extension.mjs + real core.mjs + stub SDK) in a
// temp dir, imports it with a fake fetch, and drives the tools.
// Usage: node copilot-harness.mjs <plugin-dir>
import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const pluginDir = process.argv[2]
if (!pluginDir) {
  console.error("usage: copilot-harness.mjs <plugin-dir>")
  process.exit(2)
}

const dir = mkdtempSync(join(tmpdir(), "prfb-copilot-"))
const pkg = join(dir, "pr-feedback")
const sdkDir = join(pkg, "node_modules/@github/copilot-sdk")
mkdirSync(sdkDir, { recursive: true })
copyFileSync(join(pluginDir, "copilot/extension.mjs"), join(pkg, "extension.mjs"))
copyFileSync(join(pluginDir, "core.mjs"), join(pkg, "core.mjs"))
writeFileSync(
  join(sdkDir, "package.json"),
  JSON.stringify({ name: "@github/copilot-sdk", type: "module", exports: { "./*": "./*.mjs" } }),
)
writeFileSync(
  join(sdkDir, "extension.mjs"),
  `export async function joinSession(config) {
     globalThis.__joinConfig = config
     return globalThis.__fakeSession
   }\n`,
)

// Env must be set before importing the extension (core reads at load).
const flag = join(dir, "flag")
process.env.PR_FEEDBACK_FLAG = flag
process.env.PR_FEEDBACK_POLL_MS = "200"
process.env.PR_FEEDBACK_COPILOT_STATE = join(dir, "copilot-watches.json")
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

const sent = []
const logs = []
globalThis.__fakeSession = {
  send: async ({ prompt }) => sent.push(prompt),
  log: async (m) => logs.push(m),
  on: () => () => {},
}

await import(pathToFileURL(join(pkg, "extension.mjs")).href)

const config = globalThis.__joinConfig
const toolNames = (config.tools || []).map((t) => t.name)
const flatCommands = config.commands || config.commands?.definitions || []
console.log("tools:", toolNames.join(","))
console.log("commands:", flatCommands.map((c) => c.name).join(","))

const watchTool = (config.tools || []).find((t) => t.name === "pr_feedback_watch")
const unwatchTool = (config.tools || []).find((t) => t.name === "pr_feedback_unwatch")
if (!watchTool || !unwatchTool) {
  console.log("FAIL: tools not registered in expected flat shape")
  process.exit(1)
}

const armResult = await watchTool.handler({ repo: "P3rtang/org-mcp", pr: 59 })
console.log("arm:", armResult)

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

const text = sent[0] || ""
console.log("prompt mentions new comment:", text.includes("please fix this"))
console.log("prompt mentions bot:", text.includes("p3rtang-agent[bot]"))

// Merge-stop scenario.
await watchTool.handler({ repo: "P3rtang/org-mcp", pr: 59 })
prState = "closed"
await new Promise((r) => setTimeout(r, 900))
const stopResult = await unwatchTool.handler({ repo: "P3rtang/org-mcp", pr: 59 })
console.log("after close, unwatch says:", stopResult)

const pass =
  toolNames.includes("pr_feedback_watch") &&
  text.includes("please fix this") &&
  text.includes("p3rtang-agent[bot]") &&
  String(stopResult).includes("was not being watched")
console.log(pass ? "PASS" : "FAIL")
process.exit(pass ? 0 : 1)
