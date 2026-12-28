// Drain-hook test: feeds synthetic Copilot hook payloads to
// drain-inbox.cjs and checks stdout JSON + inbox mutation.
// Usage: node drain-hook-test.mjs <plugin-dir>
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const pluginDir = process.argv[2]
if (!pluginDir) {
  console.error("usage: drain-hook-test.mjs <plugin-dir>")
  process.exit(2)
}
const script = join(pluginDir, "copilot-plugin/scripts/drain-inbox.cjs")

const dir = mkdtempSync(join(tmpdir(), "prfb-drain-"))
const inbox = join(dir, "inbox.json")
const repoDir = join(dir, "ws")
mkdirSync(repoDir, { recursive: true })
execFileSync("git", ["init", "-q", repoDir])
execFileSync("git", ["-C", repoDir, "remote", "add", "origin", "https://github.com/P3rtang/org-mcp.git"])

function runHook(event, payload) {
  const res = spawnSync(process.execPath, [script], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: {
      ...process.env,
      PR_FEEDBACK_INBOX: inbox,
      PR_FEEDBACK_HOOK_EVENT: event,
    },
  })
  return res.stdout.trim()
}

writeFileSync(
  inbox,
  JSON.stringify([
    { repo: "P3rtang/org-mcp", pr: 59, text: "FB for org-mcp#59", ts: "t" },
    { repo: "other/repo", pr: 7, text: "FB for other#7", ts: "t" },
  ]),
)

// sessionStart drains only this workspace's repo.
let out = runHook("sessionStart", { cwd: repoDir })
let parsed = out ? JSON.parse(out) : {}
console.log("sessionStart:", out)
let remaining = JSON.parse(readFileSync(inbox, "utf8"))
const step1 =
  (parsed.additionalContext || "").includes("FB for org-mcp#59") &&
  !(parsed.additionalContext || "").includes("other#7") &&
  remaining.length === 1 &&
  remaining[0].repo === "other/repo"
console.log("step1 (repo-scoped sessionStart drain):", step1 ? "PASS" : "FAIL")

// agentStop blocks with the drained text (forces a wake-up turn).
writeFileSync(
  inbox,
  JSON.stringify([{ repo: "P3rtang/org-mcp", pr: 60, text: "FB for org-mcp#60", ts: "t" }]),
)
out = runHook("agentStop", { cwd: repoDir, stopReason: "end_turn" })
parsed = out ? JSON.parse(out) : {}
const step2 = parsed.decision === "block" && (parsed.reason || "").includes("FB for org-mcp#60")
console.log("step2 (agentStop block):", step2 ? "PASS" : "FAIL")

// Empty inbox -> empty/{} output, hook never errors.
out = runHook("sessionStart", { cwd: repoDir })
const step3 = out === "" || out === "{}"
console.log("step3 (empty drain):", step3 ? "PASS" : "FAIL")

const pass = step1 && step2 && step3
console.log(pass ? "PASS" : "FAIL")
process.exit(pass ? 0 : 1)
