import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { main, type Streams } from "../src/cli.ts"
import type { LanesReport } from "../src/commands/lanes.ts"
import { renderLanes } from "../src/commands/lanes.ts"
import { assessLanes, type LaneReading, ORPHAN_AGE_MS, parseStatusZ, parseWorktreePorcelain } from "../src/lib/lanes.ts"

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
}

const DAY = 86_400_000
const past = (ms: number): Date => new Date(Date.now() - ms)

/**
 * A repo on `dev` with two linked worktrees: `wt-dirty` (branch `feature`, one commit ahead, a modified
 * file untouched 2 days, a fresh untracked file) and `wt-merged` (branch `merged` at dev, clean, idle 2 days).
 */
function fixture(): { root: string; dirty: string; merged: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "repo-lanes-")))
  dirs.push(base)
  const root = join(base, "main")
  execFileSync("git", ["init", "-q", "-b", "dev", root], { env: GIT_ENV })
  writeFileSync(join(root, "a.txt"), "a\n")
  writeFileSync(join(root, "b.txt"), "b\n")
  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "init")
  const dirty = join(base, "wt-dirty")
  const merged = join(base, "wt-merged")
  git(root, "worktree", "add", "-q", "-b", "feature", dirty)
  git(root, "worktree", "add", "-q", "-b", "merged", merged)
  writeFileSync(join(dirty, "c.txt"), "c\n")
  git(dirty, "add", "c.txt")
  git(dirty, "commit", "-q", "-m", "feature work")
  writeFileSync(join(dirty, "a.txt"), "edited\n")
  utimesSync(join(dirty, "a.txt"), past(2 * DAY), past(2 * DAY))
  writeFileSync(join(dirty, "new.txt"), "n\n")
  const idx = git(merged, "rev-parse", "--git-path", "index").trim()
  const idxPath = isAbsolute(idx) ? idx : join(merged, idx)
  utimesSync(idxPath, past(2 * DAY), past(2 * DAY))
  return { root, dirty, merged }
}

function capture(): { s: Streams; out: () => string; err: () => string } {
  let o = ""
  let e = ""
  return { s: { stdout: (t) => void (o += t), stderr: (t) => void (e += t) }, out: () => o, err: () => e }
}

describe("repo lanes on a fixture repo", () => {
  test("reports every worktree, flags the stale dirty file and the merged clean lane, and writes nothing", async () => {
    const { root, dirty, merged } = fixture()
    const mergedIdx = join(root, ".git", "worktrees", "wt-merged", "index")
    const before = statSync(mergedIdx).mtimeMs
    const c = capture()
    expect(await main(["lanes", "--json", "--root", root], c.s)).toBe(0)
    const r = JSON.parse(c.out()) as LanesReport
    expect(r.base).toBe("dev")
    expect(r.baseKnown).toBe(true)
    expect(r.lanes.map((l) => l.path)).toEqual([root, dirty, merged])

    const [m, d, g] = r.lanes
    expect(m).toMatchObject({ main: true, self: true, branch: "dev", ahead: 0, behind: 0, dirty: 0, untracked: 0 })
    expect(d).toMatchObject({ branch: "feature", ahead: 1, behind: 0, dirty: 1, untracked: 1, dirtyFiles: ["M a.txt"], untrackedFiles: ["new.txt"], staleFiles: ["a.txt"] })
    expect(Date.now() - (d?.oldestChangeMs ?? 0)).toBeGreaterThanOrEqual(2 * DAY - 60_000)
    expect(d?.lastCommitMs).toBeGreaterThan(Date.now() - DAY)
    expect(g).toMatchObject({ branch: "merged", ahead: 0, dirty: 0, untracked: 0 })

    expect(r.orphans.map((o) => [o.kind, o.path])).toEqual([
      ["stale-dirty", dirty],
      ["merged-clean", merged],
    ])
    expect(r.orphans[1]?.fix).toBe(`git worktree remove ${merged}`)
    // Read-only: the idle lane's index was not refreshed by the status read.
    expect(statSync(mergedIdx).mtimeMs).toBe(before)
  })

  test("text view: summary, main checkout and next: last; unknown base degrades to n/a", async () => {
    const { root } = fixture()
    const c = capture()
    expect(await main(["lanes", "--root", root, "--base", "no-such-ref"], c.s)).toBe(0)
    const lines = c.out().trimEnd().split("\n")
    expect(lines[0]).toContain("lanes: 3 worktrees vs no-such-ref (base not found: ahead/behind n/a)")
    expect(lines[1]).toBe(`main checkout ${root} on dev: 0 dirty, 0 untracked`)
    expect(c.out()).toContain("+?/-?")
    expect(lines.at(-1)).toStartWith("next: ")
  })

  test("a path that is not a git checkout fails with a next: line", async () => {
    const d = mkdtempSync(join(tmpdir(), "repo-lanes-none-"))
    dirs.push(d)
    const c = capture()
    expect(await main(["lanes", "--root", d], c.s)).toBe(1)
    expect(c.err()).toContain("next: ")
  })
})

const reading = (over: Partial<LaneReading>): LaneReading => ({
  path: "/w",
  head: "abcdef0123456789",
  branch: "x",
  locked: false,
  prunable: false,
  main: false,
  self: false,
  ahead: 0,
  behind: 0,
  lastCommitMs: 0,
  indexMs: 0,
  changes: [],
  ...over,
})

describe("assessLanes", () => {
  const now = 10 * DAY
  test("merged-clean needs idle 24 h and is never the main checkout or this one", () => {
    const { orphans } = assessLanes(
      [
        reading({ path: "/fresh", indexMs: now - 60_000 }),
        reading({ path: "/main", main: true }),
        reading({ path: "/self", self: true }),
        reading({ path: "/ahead", ahead: 2 }),
        reading({ path: "/old" }),
      ],
      now,
    )
    expect(orphans.map((o) => o.path)).toEqual(["/old"])
  })
  test("stale-dirty counts only paths untouched 24 h; deleted paths never count; prunable lanes get prune", () => {
    const { lanes, orphans } = assessLanes(
      [
        reading({
          path: "/busy",
          indexMs: now,
          changes: [
            { path: "old.md", code: " M", mtimeMs: now - ORPHAN_AGE_MS },
            { path: "fresh.ts", code: " M", mtimeMs: now - 1000 },
            { path: "gone.ts", code: " D", mtimeMs: null },
          ],
        }),
        reading({ path: "/gone", prunable: true, head: null }),
      ],
      now,
    )
    expect(lanes[0]).toMatchObject({ dirty: 3, staleFiles: ["old.md"], staleCount: 1, oldestChangeMs: now - ORPHAN_AGE_MS, lastActiveMs: now })
    expect(orphans.map((o) => [o.kind, o.path, o.fix.split(" ")[0]])).toEqual([
      ["stale-dirty", "/busy", "git"],
      ["prunable", "/gone", "git"],
    ])
  })
  test("render keeps live lanes before orphans and idle lanes", () => {
    const { lanes, orphans } = assessLanes([reading({ path: "/m", main: true, indexMs: now }), reading({ path: "/old" }), reading({ path: "/idle", ahead: 3 })], now)
    const report: LanesReport = { base: "dev", baseKnown: true, generatedAt: "", elapsedMs: 1, lanes, orphans }
    const { body } = renderLanes(report, now)
    const at = (s: string): number => body.findIndex((l) => l.includes(s))
    expect(at("live")).toBeLessThan(at("orphans"))
    expect(at("orphans")).toBeLessThan(at("idle, unflagged (1)"))
  })
})

describe("parsers", () => {
  test("parseWorktreePorcelain reads branch, detached head, locked and prunable", () => {
    const p = [
      "worktree /repo\nHEAD aaa\nbranch refs/heads/dev",
      "worktree /wt\nHEAD bbb\ndetached\nlocked claude agent",
      "worktree /gone\nHEAD ccc\nbranch refs/heads/feat/x\nprunable gitdir file points to non-existent location",
      "",
    ].join("\n\n")
    expect(parseWorktreePorcelain(p)).toEqual([
      { path: "/repo", head: "aaa", branch: "dev", locked: false, prunable: false },
      { path: "/wt", head: "bbb", branch: null, locked: true, prunable: false },
      { path: "/gone", head: "ccc", branch: "feat/x", locked: false, prunable: true },
    ])
  })
  test("parseStatusZ skips a rename's source field and keeps names with spaces", () => {
    expect(parseStatusZ(" M a b.ts\0R  new.ts\0old.ts\0?? dir/\0")).toEqual([
      { path: "a b.ts", code: " M" },
      { path: "new.ts", code: "R " },
      { path: "dir/", code: "??" },
    ])
  })
})
