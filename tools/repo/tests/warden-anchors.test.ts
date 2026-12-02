import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { REPO_ROOT as REPO } from "./mirror.ts"

// `warden doctor --strict` (gate check-wardens) fails when a path that a warden primer
// mentions in backticks does not exist on disk. A gitignored path exists only after some
// command has generated it, so the gate passed or failed depending on what had run in the
// checkout before: on 2026-12-02 a fresh worktree failed `check --all` on the docs-warden
// anchor `apps/docs/src/data/metrics.json` and passed on the next run, after
// check-docs-gates had generated the file. Anchors must be paths a fresh clone has.

// The same anchor grammar as the wardens CLI (bin/warden.mjs, doctor): backticked
// paths with a slash and an extension, HTML comments and tombstone lines skipped.
const ANCHOR = /`([\w@.\-]+(?:\/[\w@.\-]+)+\.[A-Za-z]{1,6})(?::(\d+))?(?:-\d+)?`/g
const TOMBSTONE = /\b(removed|deleted|do not recreate|no longer exists)\b/i

function anchors(body: string): string[] {
  const scanned = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n")
    .filter((l) => !TOMBSTONE.test(l))
    .join("\n")
  return [...scanned.matchAll(ANCHOR)].map((m) => m[1] as string).filter((p) => !p.startsWith(".wardens/"))
}

describe("warden primer anchors", () => {
  test("no primer anchors a gitignored path (check-wardens must not depend on generated files)", () => {
    const dir = join(REPO, ".claude", "agents")
    const byPath = new Map<string, Set<string>>()
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".md"))) {
      for (const p of anchors(readFileSync(join(dir, f), "utf8"))) byPath.set(p, (byPath.get(p) ?? new Set<string>()).add(f))
    }
    expect(byPath.size).toBeGreaterThan(0)
    const r = spawnSync("git", ["check-ignore", "--no-index", "--stdin"], { cwd: REPO, input: [...byPath.keys()].join("\n"), encoding: "utf8" })
    expect(r.status === 0 || r.status === 1).toBe(true)
    const ignored = r.stdout.split("\n").filter((l) => l.length > 0).map((p) => `${p} (${[...(byPath.get(p) ?? [])].join(", ")})`)
    expect(ignored).toEqual([])
  })
})
