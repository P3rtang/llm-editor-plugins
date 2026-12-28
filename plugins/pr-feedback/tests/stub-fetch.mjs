// Preload stub for daemon tests: replaces global fetch with
// fixture-driven responses. Fixture JSON path in STUB_FIXTURE,
// re-read per call so tests can mutate it between phases:
//   { prState: "open", merged: false,
//     issueComments: [...], reviewComments: [...], reviews: [...] }
import { readFileSync } from "node:fs"

function fixture() {
  try {
    return JSON.parse(readFileSync(process.env.STUB_FIXTURE, "utf8"))
  } catch {
    return {}
  }
}

globalThis.fetch = async (url) => {
  const u = String(url)
  const f = fixture()
  const ok = (data) => ({ ok: true, status: 200, json: async () => data })
  if (u.includes("/access_tokens")) {
    return { ok: false, status: 401, json: async () => ({}) }
  }
  const m = u.match(/\/repos\/(.+)\/pulls\/(\d+)$/)
  if (u.endsWith("/pulls/59")) {
    return ok({ state: f.prState || "open", merged: !!f.merged })
  }
  if (u.includes("/issues/") && u.endsWith("/comments")) return ok(f.issueComments || [])
  if (u.includes("/pulls/") && u.endsWith("/comments")) return ok(f.reviewComments || [])
  if (u.includes("/pulls/") && u.endsWith("/reviews")) return ok(f.reviews || [])
  return ok([])
}
