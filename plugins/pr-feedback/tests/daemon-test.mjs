// Daemon test: arm (fixture fetch) -> daemon auto-starts -> new
// feedback in fixture + flag touch -> inbox entry appears.
// Usage: node daemon-test.mjs <plugin-dir>
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const pluginDir = process.argv[2]
if (!pluginDir) {
  console.error("usage: daemon-test.mjs <plugin-dir>")
  process.exit(2)
}

const dir = mkdtempSync(join(tmpdir(), "prfb-daemon-"))
const fixturePath = join(dir, "fixture.json")
const flag = join(dir, "flag")
writeFileSync(flag, "")
writeFileSync(
  fixturePath,
  JSON.stringify({
    prState: "open",
    merged: false,
    issueComments: [],
    reviewComments: [
      {
        user: { login: "P3rtang" },
        created_at: "2026-01-01T00:00:00Z",
        html_url: "https://example.invalid/r1",
        body: "old comment",
      },
    ],
    reviews: [],
  }),
)

const env = {
  ...process.env,
  PR_FEEDBACK_STATE: join(dir, "watches.json"),
  PR_FEEDBACK_INBOX: join(dir, "inbox.json"),
  PR_FEEDBACK_PID: join(dir, "daemon.pid"),
  PR_FEEDBACK_DAEMON_LOG: join(dir, "daemon.log"),
  PR_FEEDBACK_FLAG: flag,
  PR_FEEDBACK_POLL_MS: "300",
  STUB_FIXTURE: fixturePath,
  NODE_OPTIONS: `--import ${pathToFileURL(join(pluginDir, "tests/stub-fetch.mjs")).href}`,
}
const daemon = join(pluginDir, "daemon.mjs")

let pid = null
try {
  const armOut = execFileSync(process.execPath, [daemon, "arm", "P3rtang/org-mcp#59"], {
    env,
    encoding: "utf8",
    timeout: 30000,
  })
  console.log("arm:", armOut.trim())

  // Daemon auto-started detached; find its pid.
  for (let i = 0; i < 20 && !pid; i++) {
    try {
      pid = Number(readFileSync(env.PR_FEEDBACK_PID, "utf8").trim()) || null
    } catch {}
    if (!pid) await new Promise((r) => setTimeout(r, 250))
  }
  console.log("daemon pid:", pid)

  // New feedback lands.
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8"))
  fixture.reviewComments.push({
    user: { login: "P3rtang" },
    created_at: "2026-02-01T00:00:00Z",
    html_url: "https://example.invalid/r2",
    body: "please fix this",
  })
  writeFileSync(fixturePath, JSON.stringify(fixture))
  writeFileSync(flag, "x")

  let inbox = []
  for (let i = 0; i < 24; i++) {
    try {
      inbox = JSON.parse(readFileSync(env.PR_FEEDBACK_INBOX, "utf8"))
    } catch {}
    if (inbox.length) break
    await new Promise((r) => setTimeout(r, 250))
  }
  const entry = inbox[0] || {}
  console.log("inbox entries:", inbox.length)
  console.log("entry mentions feedback:", (entry.text || "").includes("please fix this"))
  console.log("entry repo/pr:", entry.repo, entry.pr)

  const pass =
    !!pid &&
    inbox.length === 1 &&
    entry.repo === "P3rtang/org-mcp" &&
    entry.pr === 59 &&
    (entry.text || "").includes("please fix this")
  console.log(pass ? "PASS" : "FAIL")
  process.exitCode = pass ? 0 : 1
} finally {
  if (pid) {
    try {
      process.kill(pid, "SIGTERM")
    } catch {}
  }
}
