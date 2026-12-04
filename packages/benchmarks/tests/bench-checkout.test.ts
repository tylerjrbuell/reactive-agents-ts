// Run: bun run repo test packages/benchmarks/tests/bench-checkout.test.ts
//
// Live benches hard to disturb and hard to misread (2026-12-02 adaptive A/B):
//  (1) a refused contention preflight names who holds :11434 (pid, command, cwd,
//      likely session, stop command), pinned on a stubbed process list;
//  (2) a pinned bench worktree is created / reused / refused at another SHA, and
//      run-h3 records the checkout and dirty behavior packages of every pass;
//  (3) every cell records its SHA, and readers name the cells of each SHA and
//      whether behavior packages differ between them.
// Zero tokens, no model calls: git runs in temp repos, the host is stubbed.
import { afterAll, describe, expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  classifyHolder,
  clientSocketInodes,
  formatHolders,
  holdersOf,
  shortCmdline,
  type HolderProcess,
} from "../src/ollama-holders.js"
import { evaluateContention, formatContention, preflightEntry } from "../src/preflight-provenance.js"
import {
  behaviorDiff,
  checkoutKindOf,
  describeBehaviorDiff,
  dirtyBehaviorPackages,
  dirtyPackagesFromStatus,
  headSha,
  mixedShaReport,
} from "../src/bench-checkout.js"
import { benchWorktreePath, ensureBenchWorktree, formatBenchCommands } from "../src/bench-worktree.js"
import { mainCheckoutWarning, runH3, type H3Results } from "../src/h3/run-h3.js"
import type { runSession } from "../src/runner.js"

const temps: string[] = []
const tempDir = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true })
})

// ── (1) who holds the Ollama port ────────────────────────────────────────────

const HOME = "/home/dev"
const proc = (pid: number, cmdline: string, cwd: string | null, parentCmdline: string | null = null): HolderProcess => ({
  pid,
  ppid: 1,
  cmdline,
  cwd,
  parentCmdline,
})

/** The three holders the 2026-12-02 refusals hit, plus an `ollama run` and an unknown client. */
const STUB_PROCESSES: HolderProcess[] = [
  proc(3103205, `${HOME}/.bun/bin/bun run ${HOME}/ra/apps/cortex/server/index.ts`, `${HOME}/ra/apps/cortex`),
  proc(4000, `${HOME}/.bun/bin/bun test --timeout 15000 packages/runtime`, `${HOME}/ra`, "bun run tools/repo/repo.ts ci"),
  proc(4100, `${HOME}/.bun/bin/bun run ${HOME}/ra/packages/benchmarks/src/h3/run-h3.ts --tier qwen3:4b`, `${HOME}/ra`),
  proc(4200, "ollama run qwen3:4b", HOME),
  proc(4300, "python3 client.py", "/srv/app"),
  proc(4400, "bash", HOME),
]
const SOCKETS: Record<number, string[]> = {
  3103205: Array.from({ length: 30 }, (_, i) => String(9000 + i)),
  4000: ["8001"],
  4100: ["8002", "777"],
  4200: ["8003"],
  4300: ["8004"],
  4400: ["555"],
}

describe("contention preflight names who holds :11434", () => {
  it("parses the CLIENT ends (remote port 11434, ESTABLISHED) and leaves our own sockets out", () => {
    const tcp = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:9C40 0100007F:2CAA 01 00000000:00000000 00:00000000 00000000  1000        0 8001 1",
      "   1: 0100007F:9C41 0100007F:2CAA 01 00000000:00000000 00:00000000 00000000  1000        0 8002 1",
      "   2: 0100007F:2CAA 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 6001 1", // server end
      "   3: 0100007F:9C42 0100007F:2CAA 06 00000000:00000000 00:00000000 00000000  1000        0 0 1", // TIME_WAIT
      "   4: 0100007F:9C43 0100007F:2CAA 01 00000000:00000000 00:00000000 00000000  1000        0 8099 1", // ours
    ].join("\n")
    expect(clientSocketInodes(tcp, 11434, new Set(["8099"]))).toEqual(["8001", "8002"])
  })

  it("maps each socket to its process and names the likely session, most connections first", () => {
    const inodes = [...SOCKETS[3103205]!, "8001", "8002", "8003", "8004"]
    const holders = holdersOf(inodes, STUB_PROCESSES, (pid) => SOCKETS[pid] ?? [])
    expect(holders.map((h) => [h.pid, h.connections, h.kind])).toEqual([
      [3103205, 30, "cortex"],
      [4000, 1, "bun-test"],
      [4100, 1, "bench"],
      [4200, 1, "ollama-cli"],
      [4300, 1, "unknown"],
    ])
    expect(holders[1]!.label).toContain("bun run repo ci")
    expect(holders[0]!.stop).toStartWith("kill 3103205")
    expect(holders[0]!.stop).toContain("dev-stack.ts stop")
  })

  it("classifies by cwd too: a Cortex server started from its own dir", () => {
    expect(classifyHolder(proc(1, "bun run server/index.ts", `${HOME}/ra/apps/cortex`)).kind).toBe("cortex")
    expect(classifyHolder(proc(2, "bun run test", HOME)).kind).toBe("bun-test")
    expect(classifyHolder(proc(3, "node latest-test-report.js", HOME)).kind).toBe("unknown")
    expect(classifyHolder(proc(4, "bun test packages/runtime/", HOME, "bun tools/repo/src/cli.ts test packages/runtime")).label).toContain("started by `bun run repo`")
  })

  it("the refusal text names pid, short command line, cwd, likely session and stop command; never kills", () => {
    const holders = holdersOf([...SOCKETS[3103205]!, "8001"], STUB_PROCESSES, (pid) => SOCKETS[pid] ?? [])
    const r = evaluateContention({ ours: ["qwen3:4b"], loaded: ["qwen3:4b"], loadAvg1: 1, cpus: 16, clients: 32, holders })
    const text = formatContention(r, false)
    expect(text).toContain("PREFLIGHT REFUSED")
    expect(text).toContain("holder pid 3103205: 30 connection(s), likely Cortex dev stack")
    expect(text).toContain("stop: kill 4000")
    expect(text).toContain("read-only")
    // 32 counted, 31 held by visible processes: the rest is named as unseen with the command to list it.
    expect(text).toContain("1 connection(s) held by no process this user can see")
    expect(text).toContain("sudo ss -tnp 'dport = :11434'")
  })

  it("command lines and cwds are shortened: home as ~, long argv cut", () => {
    expect(shortCmdline(`${HOME}/.bun/bin/bun run x.ts`, 110, HOME)).toBe("~/.bun/bin/bun run x.ts")
    expect(shortCmdline("a".repeat(200), 20, HOME)).toHaveLength(20)
    const [line] = formatHolders(holdersOf(["8004"], STUB_PROCESSES, (pid) => SOCKETS[pid] ?? []), 1, HOME)
    expect(line).toContain("cmd: python3 client.py")
    expect(line).toContain("cwd: /srv/app")
  })

  it("the committed preflight entry records pid, kind and connections, never a command line or cwd", () => {
    const holders = holdersOf(["8001"], STUB_PROCESSES, (pid) => SOCKETS[pid] ?? [])
    const r = evaluateContention({ ours: ["qwen3:4b"], loaded: [], loadAvg1: 1, cpus: 16, clients: 1, holders })
    const entry = preflightEntry(r, false)
    expect(entry.holders).toEqual([{ pid: 4000, kind: "bun-test", connections: 1 }])
    expect(JSON.stringify(entry)).not.toContain(HOME)
  })

  it("a free port prints no holder section", () => {
    const r = evaluateContention({ ours: ["qwen3:4b"], loaded: ["qwen3:4b"], loadAvg1: 99, cpus: 1, clients: 0 })
    expect(formatContention(r, false)).not.toContain("Who holds")
  })
})

// ── git fixtures ─────────────────────────────────────────────────────────────

const g = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

/** A temp repo: commit A, a docs-only commit B, a reasoning commit C. */
const fixtureRepo = (): { root: string; a: string; b: string; c: string } => {
  const root = tempDir("bench-checkout-")
  g(root, "init", "-q", "-b", "main")
  g(root, "config", "user.email", "t@example.invalid")
  g(root, "config", "user.name", "t")
  g(root, "config", "commit.gpgsign", "false")
  mkdirSync(join(root, "packages", "reasoning", "src"), { recursive: true })
  mkdirSync(join(root, "wiki"), { recursive: true })
  writeFileSync(join(root, "packages", "reasoning", "src", "k.ts"), "export const k = 1\n")
  writeFileSync(join(root, "wiki", "note.md"), "a\n")
  g(root, "add", "-A")
  g(root, "commit", "-q", "--no-verify", "-m", "a")
  const a = g(root, "rev-parse", "HEAD")
  writeFileSync(join(root, "wiki", "note.md"), "b\n")
  g(root, "commit", "-q", "--no-verify", "-am", "b")
  const b = g(root, "rev-parse", "HEAD")
  writeFileSync(join(root, "packages", "reasoning", "src", "k.ts"), "export const k = 2\n")
  g(root, "commit", "-q", "--no-verify", "-am", "c")
  const c = g(root, "rev-parse", "HEAD")
  return { root, a, b, c }
}

// ── (2) checkout + pinned worktree ───────────────────────────────────────────

describe("checkout provenance and the bench worktree", () => {
  it("dirty behavior packages come from tracked edits only, mapped to their package", () => {
    const status = [" M packages/reasoning/src/kernel/x.ts", "?? packages/tools/src/new.ts", " M wiki/Hot.md", "R  packages/core/a.ts -> packages/core/b.ts", " M packages/benchmarks/tests/t.ts"].join("\n")
    expect(dirtyPackagesFromStatus(status)).toEqual(["packages/core", "packages/reasoning"])
  })

  it("main vs worktree, and dirty packages read from the real checkout", () => {
    const { root, a } = fixtureRepo()
    expect(checkoutKindOf(root)).toBe("main")
    const wt = join(root, ".claude", "worktrees", "w")
    g(root, "worktree", "add", "-q", "--detach", wt, a)
    expect(checkoutKindOf(wt)).toBe("worktree")
    expect(headSha(wt)).toBe(a)
    expect(dirtyBehaviorPackages(root)).toEqual([])
    writeFileSync(join(root, "packages", "reasoning", "src", "k.ts"), "export const k = 3\n")
    expect(dirtyBehaviorPackages(root)).toEqual(["packages/reasoning"])
  })

  it("run-h3 warns loudly from a dirty main checkout, never from a worktree or a clean main", () => {
    const pass = { at: "", gitSha: "abc", checkout: "main" as const, dirtyPackages: ["packages/reasoning"] }
    expect(mainCheckoutWarning(pass)).toContain("MAIN checkout with uncommitted edits")
    expect(mainCheckoutWarning(pass)).toContain("bench-worktree.ts --sha")
    expect(mainCheckoutWarning({ ...pass, checkout: "worktree" })).toBeNull()
    expect(mainCheckoutWarning({ ...pass, dirtyPackages: [] })).toBeNull()
  })

  it("creates the worktree at the SHA, reuses it, refuses one at another SHA, and builds once", () => {
    const { root, a, b } = fixtureRepo()
    const calls: string[] = []
    const run = (cmd: string, args: readonly string[], cwd: string): boolean => {
      calls.push(`${cmd} ${args.join(" ")}`)
      mkdirSync(join(cwd, "node_modules"), { recursive: true })
      return true
    }
    const first = ensureBenchWorktree({ sha: a.slice(0, 7), mainRoot: root, build: true, run })
    expect(first.error).toBeUndefined()
    expect(first.path).toBe(benchWorktreePath(root, a))
    expect(first.path).toEndWith(`.claude/worktrees/bench-${a.slice(0, 9)}`)
    expect(first).toMatchObject({ sha: a, created: true, built: true })
    expect(headSha(first.path!)).toBe(a)
    expect(calls).toEqual(["bun install --frozen-lockfile", "bunx turbo run build --filter=@reactive-agents/benchmarks^..."])
    // Reuse: the ready stamp names this SHA, so nothing is installed or built again.
    const again = ensureBenchWorktree({ sha: a, mainRoot: root, build: true, run })
    expect(again).toMatchObject({ path: first.path, created: false, built: false })
    expect(calls).toHaveLength(2)
    // The directory for SHA `a` moved to another commit: refused, not silently reused.
    g(first.path!, "checkout", "-q", "--detach", b)
    expect(ensureBenchWorktree({ sha: a, mainRoot: root, build: false }).error).toContain(`exists at ${b}`)
    expect(ensureBenchWorktree({ sha: "nope-not-a-sha", mainRoot: root, build: false }).error).toContain("is not a commit")
  })

  it("prints the command prefix that runs H3, an arm and the gate from the worktree", () => {
    const text = formatBenchCommands("/r/.claude/worktrees/bench-abc123456", "abc1234567890", "/r")
    expect(text).toContain("timeout 590 bun run /r/.claude/worktrees/bench-abc123456/packages/benchmarks/src/h3/run-h3.ts")
    // Final-turn thinking is on by default (adaptive gate 2026-12-02), so the env-switched arm is the off one.
    expect(text).toContain("RA_FINAL_TURN_THINKING=off")
    expect(text).toContain("/r/.claude/worktrees/bench-abc123456/packages/benchmarks/src/gate/adaptive-cli.ts")
    expect(text).toContain("cd /r")
  })
})

// ── (3) per-pass SHAs and the mixed-SHA report ───────────────────────────────

describe("every pass records its SHA; readers report a mixed-SHA file", () => {
  it("behaviorDiff: identical across a docs-only commit, names the package across a reasoning commit, null for an unknown SHA", () => {
    const { root, a, b, c } = fixtureRepo()
    expect(behaviorDiff(a, b, root)).toEqual([])
    expect(behaviorDiff(a, c, root)).toEqual(["packages/reasoning"])
    expect(behaviorDiff(a, "0".repeat(40), root)).toBeNull()
    expect(describeBehaviorDiff(a, b, [])).toContain("identical")
    expect(describeBehaviorDiff(a, c, ["packages/reasoning"])).toContain("DIFFER in packages/reasoning")
    expect(describeBehaviorDiff(a, c, null)).toContain("UNKNOWN")
  })

  it("behaviorDiff from a subdirectory cwd (the real entry point) still sees repo-relative behavior paths", () => {
    const { root, a, b, c } = fixtureRepo()
    const sub = join(root, "packages", "benchmarks", "src")
    mkdirSync(sub, { recursive: true })
    expect(behaviorDiff(a, c, sub)).toEqual(["packages/reasoning"])
    expect(behaviorDiff(a, b, sub)).toEqual([])
    expect(behaviorDiff(a, a, sub)).toEqual([])
    expect(behaviorDiff(a, "0".repeat(40), sub)).toBeNull()
    expect(behaviorDiff(a, c, join(root, "no-such-dir"))).toBeNull()
  })

  it("behaviorDiff ignores a commit that changes only a file outside BEHAVIOR_PATHS", () => {
    const { root, a, b } = fixtureRepo()
    expect(behaviorDiff(a, b, join(root, "wiki"))).toEqual([])
  })

  it("one SHA: no report", () => {
    expect(mixedShaReport([{ file: "/x/off.json", gitSha: "a1", cells: [{ cellId: "c1", gitSha: "a1" }, { cellId: "c2" }] }])).toBeNull()
  })

  it("names which cells came from which SHA (per file) and whether behavior code differs; legacy cells are marked", () => {
    const lines = mixedShaReport(
      [
        { file: "/x/off-qwen3-4b.json", gitSha: "21191dc3daaaa", cells: [{ cellId: "q|rw-2|0" }, { cellId: "q|rw-3|0" }] },
        { file: "/x/ftt-qwen3-4b.json", gitSha: "7039cfac2bbbb", cells: [{ cellId: "q|rw-2|0", gitSha: "7039cfac2bbbb" }, { cellId: "q|rw-3|0", gitSha: "55fcbe8da0000" }] },
      ],
      (_a, b) => (b.startsWith("7039") ? [] : ["packages/reasoning"]),
    )!
    expect(lines[0]).toContain("3 commits")
    expect(lines[1]).toBe("  21191dc3d: 2 cell(s) in off-qwen3-4b.json (some cells predate per-pass SHAs; attributed to the file's start SHA): q|rw-2|0, q|rw-3|0")
    expect(lines[2]).toBe("  7039cfac2: 1 cell(s) in ftt-qwen3-4b.json: q|rw-2|0")
    expect(lines[3]).toBe("  55fcbe8da: 1 cell(s) in ftt-qwen3-4b.json: q|rw-3|0")
    expect(lines[4]).toContain("21191dc3d..7039cfac2: identical")
    expect(lines[5]).toContain("21191dc3d..55fcbe8da: DIFFER in packages/reasoning")
  })

  it("run-h3 stamps every cell with the pass SHA and appends one pass record per invocation", async () => {
    const root = tempDir("h3-pass-")
    mkdirSync(join(root, ".git"))
    const out = join(root, "wiki", "r.json")
    const fake: typeof runSession = async (session) => ({
      generatedAt: "", runs: [], sessionId: "h3", sessionVersion: "1", gitSha: "x",
      reproducibility: { judgeModelSha: "", judgeCodeSha: "", runId: "", replayCommand: "" },
      taskReports: [{
        taskId: session.taskIds?.[0] ?? "", modelVariantId: "m", variantId: "v", variantLabel: "v",
        meanScores: [], variance: 0, meanTokens: 0, meanBilledTokens: 0, meanCacheReadTokens: 0, meanDurationMs: 0, passRate: 1, solveRate: 1,
        runs: [{ runIndex: 0, dimensions: [], tokensUsed: 1, durationMs: 1, status: "pass", output: "" }],
      }],
    })
    const opts = { out, traceRoot: join(root, "t"), tiers: ["qwen3:4b"], k: 1, budgetSec: 10_000, cellTimeoutSec: 1, allowContention: true, taskFilter: ["h3-exact-value"] }
    expect((await runH3(opts, { runSession: fake })).error).toBeUndefined()
    expect((await runH3({ ...opts, k: 2 }, { runSession: fake })).error).toBeUndefined()
    const r = JSON.parse(readFileSync(out, "utf8")) as H3Results
    const sha = headSha()
    expect(r.cells.map((c) => c.gitSha)).toEqual([sha, sha])
    expect(r.provenance?.passes?.map((p) => p.gitSha)).toEqual([sha, sha])
    expect(["main", "worktree"]).toContain(r.provenance?.checkout ?? "")
    expect(Array.isArray(r.provenance?.dirtyPackages)).toBe(true)
  }, 30_000)
})
