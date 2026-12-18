import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { main, type Streams } from "../src/cli.ts"
import { measureMission, parseLedger, quantile, resolveLedgerPath, spread } from "../src/lib/mission-stats.ts"
import {
  evaluate,
  listSessions,
  loadBaseline,
  mainCheckoutName,
  measureBefore,
  measureSessions,
  measureTokens,
  transcriptDir,
  transcriptDirs,
} from "../src/commands/session-stats.ts"

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const turn = (...blocks: object[]): string => JSON.stringify({ type: "assistant", message: { role: "assistant", content: blocks } })
const use = (name: string, input: object, id = "t"): object => ({ type: "tool_use", id, name, input })
const bash = (command: string): string => turn(use("Bash", { command }))
const result = (id: string, content: unknown): string =>
  JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } })
const lines450 = Array.from({ length: 450 }, (_, i) => `line ${i}`).join("\n")

function setup(): { dir: string; a: string; b: string; c: string } {
  const dir = mkdtempSync(join(tmpdir(), "repo-sessions-"))
  dirs.push(dir)
  const a = join(dir, "aaa.jsonl")
  const b = join(dir, "bbb.jsonl")
  const c = join(dir, "ccc.jsonl")
  writeFileSync(
    a,
    [
      bash("bun test packages/x | tail"),
      bash("python3 - <<'EOF'\np = open('f').read().replace('a','b')\nEOF"),
      turn(use("Edit", { file_path: "/x", old_string: "a", new_string: "b" })),
      turn(use("Agent", { prompt: "go" })),
      result("d1", "denied\n[source: tools/repo/rules.json#no-piped-test]"),
    ].join("\n"),
  )
  writeFileSync(
    b,
    [
      turn(use("Read", { file_path: "/big" }, "r1")),
      result("r1", lines450),
      bash("grep -rn foo wiki/"),
      turn(use("Grep", { pattern: "x" })),
      '{"type":"assistant", broken',
      bash("sed -i s/a/b/ f"),
    ].join("\n"),
  )
  writeFileSync(
    c,
    [
      bash("bun test a --timeout 1"),
      turn(use("Read", { file_path: "/big", limit: 500 }, "r2")),
      result("r2", [{ type: "text", text: lines450 }]),
    ].join("\n"),
  )
  mkdirSync(join(dir, "ccc", "subagents"), { recursive: true })
  writeFileSync(
    join(dir, "ccc", "subagents", "agent-1.jsonl"),
    [turn(use("Edit", { file_path: "/y" })), turn({ type: "text", text: "done" })].join("\n"),
  )
  utimesSync(a, new Date("2026-10-01T00:00:00Z"), new Date("2026-10-01T00:00:00Z"))
  utimesSync(b, new Date("2026-11-05T00:00:00Z"), new Date("2026-11-05T00:00:00Z"))
  utimesSync(c, new Date("2026-11-06T00:00:00Z"), new Date("2026-11-06T00:00:00Z"))
  return { dir, a, b, c }
}

describe("measureSessions", () => {
  test("hand-computed counts over 3 fixtures (+ subagent file)", () => {
    const { a, b, c } = setup()
    const m = measureSessions([a, b, c])
    expect(m).toEqual({
      sessions: 3,
      bunTestCalls: 2,
      pipedBunTest: 1,
      scriptedEdits: 2,
      editToolCalls: 2,
      agentSpawns: 1,
      subagentTurns: 2,
      mainTurns: 10,
      hookDenies: 1,
      hookDeniesByRule: { "no-piped-test": 1 },
      repeatedDenies: {},
      warns: 0,
      overrides: 0,
      searchCalls: 2,
      shellGrepCalls: 1,
      wholeFileReadsOver400Lines: 1,
      skippedLines: 1,
    })
  })
  test("malformed line is counted, never thrown", () => {
    const { b } = setup()
    expect(() => measureSessions([b])).not.toThrow()
    expect(measureSessions([b]).skippedLines).toBe(1)
  })
  test("missing file is skipped, not thrown", () => {
    expect(measureSessions(["/nonexistent/x.jsonl"]).skippedLines).toBe(1)
  })
})

describe("shellGrepCalls / searchCalls classification", () => {
  function count(commands: string[]): { shell: number; search: number } {
    const dir = mkdtempSync(join(tmpdir(), "repo-grep-"))
    dirs.push(dir)
    const p = join(dir, "s.jsonl")
    writeFileSync(p, commands.map(bash).join("\n"))
    const m = measureSessions([p])
    return { shell: m.shellGrepCalls, search: m.searchCalls }
  }
  test("counts recursive/unscoped grep, rg, ag", () => {
    expect(count(["grep -rn foo wiki/", "rg foo", "ugrep -r x packages", "ls && grep -R x ."])).toEqual({ shell: 4, search: 4 })
  })
  test("ignores pipe-fed, git grep, single-file, non-recursive, outside-repo", () => {
    const r = count([
      "git log | grep fix",
      "git grep -n x -- f.ts",
      "grep -n foo packages/core/src/x.ts",
      "grep foo file.txt",
      "grep -rn foo /tmp/scratch",
      "grep -rn foo ./node_modules/pkg",
      "grep -rn foo ~/notes",
      "rg foo src/one.ts",
    ])
    expect(r.shell).toBe(0)
    expect(r.search).toBe(0)
  })
  test("find and repo find count as searches but not shell greps", () => {
    expect(count(["find . -name '*.ts'", "bun run repo find foo"])).toEqual({ shell: 0, search: 2 })
  })
})

describe("baseline.json", () => {
  test("measured reproduces itself over fixtures and has the published/measured split", () => {
    const { dir } = setup()
    const first = measureBefore(dir, Date.parse("2026-11-06T00:00:00Z"))
    const second = measureBefore(dir, Date.parse("2026-11-06T00:00:00Z"))
    expect(first).toEqual(second)
    expect(first.files).toBe(2)
    expect(first.metrics).toEqual(measureSessions(listSessions(dir, undefined).filter((p) => !p.endsWith("ccc.jsonl"))))
    const file = loadBaseline()
    expect(file.published.bunTestCalls).toBe(491)
    expect(file.measured.sessions).toBe(6)
    for (const k of ["bunTestCalls", "pipedBunTest", "scriptedEdits", "editToolCalls", "searchCalls", "shellGrepCalls"] as const)
      expect(typeof file.measured[k]).toBe("number")
  })
  test("--json carries published; human output uses measured", async () => {
    const { dir } = setup()
    const out = (args: string[]): Promise<string> => {
      let o = ""
      return main(["session-stats", "--dir", dir, "--root", dir, ...args], { stdout: (t) => void (o += t), stderr: () => {} }).then(() => o)
    }
    expect(await out([])).toContain("(baseline 557)")
    const doc: unknown = JSON.parse(await out(["--json"]))
    expect(doc).toMatchObject({ published: { bunTestCalls: 491 }, baseline: { bunTestCalls: 557 }, metrics: { hookDeniesByRule: { "no-piped-test": 1 } } })
  })
})

describe("listSessions / transcriptDir", () => {
  test("--since excludes older files by mtime", () => {
    const { dir } = setup()
    expect(listSessions(dir, undefined).length).toBe(3)
    expect(listSessions(dir, Date.parse("2026-11-04")).map((p) => p.slice(-9))).toEqual(["bbb.jsonl", "ccc.jsonl"])
  })
  test("slug matches Claude Code's", () => {
    expect(transcriptDir("/home/u/a_b/c", "/h")).toBe("/h/.claude/projects/-home-u-a-b-c")
  })
})

/** Synthetic assistant record carrying usage; one message id may span several lines (one per content block). */
const usageTurn = (id: string, u: { in: number; read: number; create: number; out: number }): string =>
  JSON.stringify({
    type: "assistant",
    message: {
      id,
      role: "assistant",
      usage: { input_tokens: u.in, cache_read_input_tokens: u.read, cache_creation_input_tokens: u.create, output_tokens: u.out },
      content: [{ type: "text", text: "x" }],
    },
  })

describe("measureTokens", () => {
  function fixtureHome(): { projects: string; a: string; b: string } {
    const home = mkdtempSync(join(tmpdir(), "repo-tokens-"))
    dirs.push(home)
    const projects = join(home, ".claude", "projects")
    const a = join(projects, "-home-u-repos-demo-repo")
    const b = join(projects, "-home-u-wt-demo-repo-feature")
    mkdirSync(join(a, "s1", "subagents"), { recursive: true })
    mkdirSync(b, { recursive: true })
    mkdirSync(join(projects, "-home-u-other-project"), { recursive: true })
    mkdirSync(join(projects, "-home-u-wt-demo-repo-empty"), { recursive: true })
    writeFileSync(
      join(a, "s1.jsonl"),
      [
        usageTurn("m1", { in: 10, read: 100, create: 5, out: 1 }),
        usageTurn("m1", { in: 10, read: 100, create: 5, out: 7 }),
        '{"type":"assistant", broken',
        usageTurn("m2", { in: 2, read: 20, create: 0, out: 3 }),
      ].join("\n"),
    )
    writeFileSync(join(a, "s1", "subagents", "agent-1.jsonl"), usageTurn("m3", { in: 1, read: 50, create: 2, out: 4 }))
    writeFileSync(join(b, "s2.jsonl"), [usageTurn("m4", { in: 3, read: 30, create: 1, out: 2 }), turn({ type: "text", text: "no usage" })].join("\n"))
    writeFileSync(join(projects, "-home-u-other-project", "s9.jsonl"), usageTurn("m9", { in: 999, read: 999, create: 999, out: 999 }))
    return { projects, a, b }
  }
  test("transcriptDirs picks every dir naming the main checkout, sorted, others excluded", () => {
    const { projects, a, b } = fixtureHome()
    expect(transcriptDirs("demo-repo", projects)).toEqual([a, join(projects, "-home-u-wt-demo-repo-empty"), b])
    expect(transcriptDirs("demo_repo", projects)).toEqual(transcriptDirs("demo-repo", projects))
    expect(transcriptDirs("demo-repo", join(projects, "missing"))).toEqual([])
  })
  test("two dirs: main/subagent split, duplicate ids counted once (max), malformed and usage-less lines skipped", () => {
    const { projects } = fixtureHome()
    const paths = transcriptDirs("demo-repo", projects).flatMap((d) => listSessions(d, undefined))
    expect(paths.length).toBe(2)
    expect(measureTokens(paths)).toEqual({
      main: { input: 15, cacheRead: 150, cacheCreate: 6, output: 12, modelCalls: 3 },
      subagent: { input: 1, cacheRead: 50, cacheCreate: 2, output: 4, modelCalls: 1 },
    })
  })
  test("a dir with no transcripts yields zero tokens", () => {
    const { projects } = fixtureHome()
    const empty = listSessions(join(projects, "-home-u-wt-demo-repo-empty"), undefined)
    const z = { input: 0, cacheRead: 0, cacheCreate: 0, output: 0, modelCalls: 0 }
    expect(measureTokens(empty)).toEqual({ main: z, subagent: z })
  })
  test("mainCheckoutName: git common dir's parent; non-repo falls back to the root's basename", () => {
    const REPO = join(import.meta.dir, "..", "..", "..")
    expect(mainCheckoutName(REPO).length).toBeGreaterThan(0)
    const plain = mkdtempSync(join(tmpdir(), "repo-nogit-"))
    dirs.push(plain)
    expect(mainCheckoutName(plain)).toBe(plain.slice(plain.lastIndexOf("/") + 1))
  })
  test("--all-dirs via --projects aggregates dirs; --json carries the tokens block", async () => {
    const { projects } = fixtureHome()
    const root = join(projects, "..", "..", "demo-repo")
    mkdirSync(root, { recursive: true })
    let o = ""
    const code = await main(["session-stats", "--all-dirs", "--projects", projects, "--root", root, "--json"], { stdout: (t) => void (o += t), stderr: () => {} })
    expect(code).toBe(0)
    const doc = JSON.parse(o) as { metrics: { sessions: number }; dirs: string[]; tokens: { main: { modelCalls: number }; subagent: { modelCalls: number } } }
    expect(doc.metrics.sessions).toBe(2)
    expect(doc.dirs.length).toBe(3)
    expect(doc.tokens.main.modelCalls).toBe(3)
    expect(doc.tokens.subagent.modelCalls).toBe(1)
  })
  test("--all-dirs: overrides check is not evaluated (logs cover one worktree), never a FAIL or a pass", async () => {
    const { projects, b } = fixtureHome()
    writeFileSync(join(b, "s3.jsonl"), usageTurn("m5", { in: 1, read: 1, create: 0, out: 1 }))
    const root = join(projects, "..", "..", "demo-repo")
    mkdirSync(join(root, ".repo-logs"), { recursive: true })
    const ts = new Date().toISOString()
    writeFileSync(join(root, ".repo-logs", "overrides.jsonl"), Array.from({ length: 7 }, () => JSON.stringify({ ruleId: "x", ts })).join("\n"))
    let o = ""
    let e = ""
    const args = ["session-stats", "--all-dirs", "--projects", projects, "--root", root, "--since", "2026-01-01"]
    const code = await main(args, { stdout: (t) => void (o += t), stderr: (t) => void (e += t) })
    expect(o).toContain("sessions 3")
    expect(o).not.toContain("FAIL hook-overrides")
    expect(o).toContain("skip hook-overrides: not evaluated")
    expect(code).toBe(0)
    let j = ""
    await main([...args, "--json"], { stdout: (t) => void (j += t), stderr: () => {} })
    const doc = JSON.parse(j) as { checks: { id: string; ok: boolean | null; note: string }[] }
    const check = doc.checks.find((c) => c.id === "hook-overrides")
    expect(check?.ok).toBeNull()
    expect(check?.note).toContain("--all-dirs")
    expect(e).not.toContain("hook-overrides")
    // The raw counts stay visible, but say they come from one checkout, not the aggregated sessions.
    expect(o).toContain("overrides: 7 (this checkout's .repo-logs only)")
    expect(o).toContain("warns: 0 (this checkout's .repo-logs only)")
    expect((JSON.parse(j) as { logsCoverSessions: boolean }).logsCoverSessions).toBe(false)
  })
  test("single dir: overrides and warns lines carry no scope caveat", async () => {
    const { a } = fixtureHome()
    const root = join(a, "..", "..", "..", "demo-root")
    mkdirSync(root, { recursive: true })
    let o = ""
    let j = ""
    await main(["session-stats", "--dir", a, "--root", root], { stdout: (t) => void (o += t), stderr: () => {} })
    await main(["session-stats", "--dir", a, "--root", root, "--json"], { stdout: (t) => void (j += t), stderr: () => {} })
    expect(o).toContain("  overrides: 0\n")
    expect(o).not.toContain("this checkout's")
    expect((JSON.parse(j) as { logsCoverSessions: boolean }).logsCoverSessions).toBe(true)
  })
  test("mainCheckoutName resolves a linked worktree to the main checkout, even under a hook's GIT_DIR", () => {
    const main0 = join(mkdtempSync(join(tmpdir(), "repo-wt-")), "primary-checkout")
    dirs.push(join(main0, ".."))
    const git = (cwd: string, ...a: string[]) => spawnSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8" })
    expect(spawnSync("git", ["init", "-q", main0]).status).toBe(0)
    expect(git(main0, "commit", "-q", "--allow-empty", "-m", "i").status).toBe(0)
    const wt = join(main0, "..", "linked-worktree")
    expect(git(main0, "worktree", "add", "-q", wt, "-b", "wt").status).toBe(0)
    expect(mainCheckoutName(wt)).toBe("primary-checkout")
    // Bun's child_process ignores runtime `process.env` edits: GIT_DIR must be in a child's start env.
    const script = `import { mainCheckoutName } from ${JSON.stringify(join(import.meta.dir, "../src/commands/session-stats.ts"))}\nconsole.log(mainCheckoutName(${JSON.stringify(wt)}))`
    const child = spawnSync(process.execPath, ["-e", script], { cwd: main0, env: { ...process.env, GIT_DIR: join(main0, ".git") }, encoding: "utf8", timeout: 30_000 })
    expect(child.stdout.trim()).toBe("primary-checkout")
  })
  test("evaluate without the local-logs flag still judges overrides", () => {
    const m = measureSessions([])
    expect(evaluate({ ...m, sessions: 3, overrides: 7 }, {}).find((c) => c.id === "hook-overrides")?.ok).toBe(false)
    expect(evaluate({ ...m, sessions: 3, overrides: 7 }, {}, { logsCoverSessions: false }).find((c) => c.id === "hook-overrides")?.ok).toBeNull()
  })
  test("--dir with --all-dirs is a usage error", async () => {
    const r = await main(["session-stats", "--all-dirs", "--dir", "/x"], { stdout: () => {}, stderr: () => {} })
    expect(r).toBe(2)
  })
})

describe("evaluate", () => {
  const base = { sessions: 3, bunTestCalls: 100, pipedBunTest: 5, scriptedEdits: 1, editToolCalls: 5, agentSpawns: 0, subagentTurns: 0, mainTurns: 0, hookDenies: 0, hookDeniesByRule: {}, repeatedDenies: {}, warns: 0, overrides: 6, searchCalls: 100, shellGrepCalls: 5, wholeFileReadsOver400Lines: 0, skippedLines: 0 }
  test("all pass at the limits", () => {
    expect(evaluate(base, {}).every((c) => c.ok)).toBe(true)
  })
  test("each threshold can fail", () => {
    const bad = evaluate({ ...base, pipedBunTest: 6, scriptedEdits: 6, overrides: 7, shellGrepCalls: 6 }, {})
    const failing = bad.filter((c) => !c.ok).map((c) => c.id)
    expect(failing).toEqual(["piped-bun-test", "scripted-edits", "hook-overrides", "shell-grep"])
  })
})

describe("per-warden missions (--agent-type)", () => {
  const ts = (iso: string, line: string): string => JSON.stringify({ ...(JSON.parse(line) as object), timestamp: iso })
  const start = (iso: string): string => JSON.stringify({ type: "user", timestamp: iso, message: { role: "user", content: "brief" } })
  const read = (id: string, file_path: string, extra: object = {}): string => turn(use("Read", { file_path, ...extra }, id))
  const deny = (id: string): string => result(id, "denied\n[source: tools/repo/rules.json#no-shell-grep-repo]")
  const ledgerLine = (o: object): string => JSON.stringify({ ts: "2026-11-20T00:00:00Z", session_id: "s", warden: "kernel-warden", ...o })

  /** Two transcript dirs naming `demo-repo`, missions of three agent types, and a ledger (hand-computed below). */
  function fixture(): { projects: string; root: string; ledger: string } {
    const home = mkdtempSync(join(tmpdir(), "repo-missions-"))
    dirs.push(home)
    const projects = join(home, ".claude", "projects")
    const subA = join(projects, "-home-u-repos-demo-repo", "s1", "subagents")
    const subB = join(projects, "-home-u-wt-demo-repo-feature", "s2", "subagents")
    mkdirSync(subA, { recursive: true })
    mkdirSync(subB, { recursive: true })
    const agent = (dir: string, id: string, type: string | undefined, lines: string[]): void => {
      writeFileSync(join(dir, `agent-${id}.jsonl`), lines.join("\n"))
      if (type !== undefined) writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify({ agentType: type, description: "x" }))
    }
    agent(subA, "a1", "kernel-warden", [
      start("2026-11-20T10:00:00Z"),
      usageTurn("m1", { in: 10, read: 100, create: 5, out: 1 }),
      usageTurn("m1", { in: 10, read: 100, create: 5, out: 7 }),
      read("r1", "/x"),
      read("r2", "/x", { offset: 10, limit: 5 }),
      read("r3", "/y"),
      read("r4", "/x"),
      deny("r4"),
      '{"type":"assistant", broken',
      usageTurn("m2", { in: 2, read: 20, create: 0, out: 3 }),
    ])
    agent(subA, "a2", "kernel-warden", [start("2026-11-25T00:00:00Z"), usageTurn("m3", { in: 1, read: 50, create: 2, out: 4 })])
    agent(subA, "a3", "tooling-warden", [start("2026-11-25T00:00:00Z"), usageTurn("m8", { in: 900, read: 900, create: 900, out: 900 })])
    agent(subA, "a4", "kernel-warden", [start("2026-12-20T00:00:00Z"), usageTurn("m9", { in: 900, read: 900, create: 900, out: 900 })])
    agent(subA, "a5", undefined, [start("2026-11-25T00:00:00Z"), usageTurn("m10", { in: 900, read: 900, create: 900, out: 900 })])
    agent(subB, "a6", "kernel-warden", [ts("2026-11-17T00:00:00.000Z", usageTurn("m4", { in: 3, read: 30, create: 1, out: 2 }))])
    agent(subB, "a7", "kernel-warden", [start("2026-12-16T00:00:00Z"), usageTurn("m11", { in: 900, read: 900, create: 900, out: 900 })])
    const ledger = join(home, "ledger.jsonl")
    writeFileSync(
      ledger,
      [
        ledgerLine({ agent_id: "a1", event: "deny", tool: "Bash", reason: "r" }),
        ledgerLine({ agent_id: "a1", event: "report", valid: false, status: null }),
        ledgerLine({ agent_id: "a1", event: "deny", tool: "Bash", reason: "r" }),
        "torn {",
        ledgerLine({ agent_id: "a1", event: "report", valid: true, status: "completed" }),
        ledgerLine({ agent_id: "a2", event: "deny", tool: "Bash", reason: "r" }),
        ledgerLine({ agent_id: "a2", event: "report", valid: true, status: "failed" }),
        ledgerLine({ agent_id: "a3", event: "deny", tool: "Bash", reason: "r" }),
      ].join("\n"),
    )
    const root = join(home, "demo-repo")
    mkdirSync(root, { recursive: true })
    return { projects, root, ledger }
  }

  async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
    let out = ""
    let err = ""
    const code = await main(["session-stats", ...args], { stdout: (t) => void (out += t), stderr: (t) => void (err += t) })
    return { code, out, err }
  }

  test("quantile: linear interpolation between closest ranks; empty spread is null", () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5)
    expect(quantile([6, 7, 27], 0.25)).toBe(6.5)
    expect(quantile([6, 7, 27], 0.75)).toBe(17)
    expect(quantile([5], 0.25)).toBe(5)
    expect(spread([])).toBeNull()
    expect(spread([27, 6, 7])).toEqual({ median: 7, p25: 6.5, p75: 17 })
  })

  test("measureMission: first timestamp, billed vs cache-read tokens (one count per message id), hook denies, repeated reads", () => {
    const { projects } = fixture()
    const text = readFileSync(join(projects, "-home-u-repos-demo-repo", "s1", "subagents", "agent-a1.jsonl"), "utf8")
    expect(measureMission(text)).toEqual({
      startMs: Date.parse("2026-11-20T10:00:00Z"),
      tokens: { input: 12, cacheRead: 120, cacheCreate: 5, output: 10, modelCalls: 2 },
      hookDenies: 1,
      repeatedReads: 2,
    })
  })

  test("parseLedger: denies counted per agent_id, last report wins, torn lines skipped", () => {
    const { ledger } = fixture()
    const agents = parseLedger(readFileSync(ledger, "utf8"))
    expect(agents.get("a1")).toEqual({ denies: 2, report: { valid: true, status: "completed" } })
    expect(agents.get("a2")).toEqual({ denies: 1, report: { valid: true, status: "failed" } })
    expect(agents.get("a6")).toBeUndefined()
  })

  test("resolveLedgerPath: --ledger, WARDEN_LEDGER_PATH, WARDEN_LEDGER_DIR, main checkout of a linked worktree, local", () => {
    const linked = { gitDir: "/m/.git/worktrees/wt", commonDir: "/m/.git" }
    const env = { WARDEN_LEDGER_PATH: "p/l.jsonl", WARDEN_LEDGER_DIR: "/d" }
    expect(resolveLedgerPath("/r", { flag: "/f.jsonl", env, git: linked })).toEqual({ path: "/f.jsonl", source: "--ledger" })
    expect(resolveLedgerPath("/r", { env, git: linked })).toEqual({ path: "/r/p/l.jsonl", source: "WARDEN_LEDGER_PATH" })
    expect(resolveLedgerPath("/r", { env: { WARDEN_LEDGER_DIR: "/d", WARDEN_LEDGER_PATH: " " }, git: linked })).toEqual({ path: "/d/ledger.jsonl", source: "WARDEN_LEDGER_DIR" })
    expect(resolveLedgerPath("/r", { env: {}, git: linked })).toEqual({ path: "/m/.wardens/ledger.jsonl", source: "main checkout" })
    expect(resolveLedgerPath("/r", { env: {}, git: { gitDir: "/r/.git", commonDir: "/r/.git" } })).toEqual({ path: "/r/.wardens/ledger.jsonl", source: "local" })
    expect(resolveLedgerPath("/r", { env: {}, git: { gitDir: "/m.git/worktrees/wt", commonDir: "/m.git" } }).source).toBe("local")
    expect(resolveLedgerPath("/r", { env: {}, git: null })).toEqual({ path: "/r/.wardens/ledger.jsonl", source: "local" })
  })

  test("summary: agentType filter, window (--since inclusive, --until exclusive), ledger join, unknown report not invalid", async () => {
    const { projects, root, ledger } = fixture()
    const base = ["--all-dirs", "--projects", projects, "--root", root, "--agent-type", "kernel-warden", "--ledger", ledger]
    const r = await run([...base, "--since", "2026-11-17", "--until", "2026-12-16"])
    expect(r.code).toBe(0)
    const lines = r.out.trim().split("\n")
    expect(lines[0]).toBe("missions 3 kernel-warden (start >= 2026-11-17, < 2026-12-16) in 2 transcript dirs; 1 subagent transcript without meta skipped")
    expect(r.out).toContain("  billed tokens/mission (input+cacheCreate+output): median 7 (p25..p75 6.5..17), total 40\n")
    expect(r.out).toContain("  cache-read tokens/mission: median 50 (p25..p75 40..85), total 200\n")
    expect(r.out).toContain("  warden denies/mission: median 1 (p25..p75 0.5..1.5), total 3\n")
    expect(r.out).toContain("  hook denies/mission: median 0 (p25..p75 0..0.5), total 1\n")
    expect(r.out).toContain("  repeated reads/mission: median 0 (p25..p75 0..1), total 2\n")
    expect(r.out).toContain("  report: valid 2/2 reported (100.0%), completed 1/2 reported (50.0%), unknown 1\n")
    expect(r.out).toContain(`  ledger: ${ledger} (--ledger); records for 2/3 missions\n`)
    expect(lines.at(-1)?.startsWith("next: ")).toBe(true)
    expect(r.out).not.toContain("bunTestCalls")

    const j = await run([...base, "--since", "2026-11-17", "--until", "2026-12-16", "--json"])
    const doc = JSON.parse(j.out) as { agentType: string; summary: { n: number; noMeta: number }; missions: Record<string, unknown>[] }
    expect(doc.agentType).toBe("kernel-warden")
    expect(doc.summary).toMatchObject({ n: 3, noMeta: 1, inLedger: 2, reported: 2, valid: 2, completed: 1, unknown: 1 })
    expect(doc.missions.map((m) => m.agentId)).toEqual(["a6", "a1", "a2"])
    expect(doc.missions[1]).toMatchObject({ agentId: "a1", sessionId: "s1", start: "2026-11-20T10:00:00.000Z", billed: 27, cacheRead: 120, inLedger: true, wardenDenies: 2, hookDenies: 1, repeatedReads: 2, report: { valid: true, status: "completed" } })
    expect(doc.missions[0]).toMatchObject({ agentId: "a6", sessionId: "s2", report: "unknown", inLedger: false, wardenDenies: 0 })

    const all = JSON.parse((await run([...base, "--json"])).out) as { summary: { n: number } }
    expect(all.summary.n).toBe(5)
  })

  test("no missions: n 0 without NaN; missing ledger file: every report unknown", async () => {
    const { projects, root } = fixture()
    const r = await run(["--all-dirs", "--projects", projects, "--root", root, "--agent-type", "nobody-warden", "--ledger", join(root, "none.jsonl")])
    expect(r.code).toBe(0)
    expect(r.out).toContain("missions 0 nobody-warden")
    expect(r.out).not.toContain("NaN")
    expect(r.out).toContain("(--ledger; not found, every report unknown)")
    expect(r.out).toContain("  billed tokens/mission (input+cacheCreate+output): n/a\n")
  })

  test("--until, --ledger need --agent-type; bad --until is a usage error", async () => {
    expect((await run(["--until", "2026-12-01"])).code).toBe(2)
    expect((await run(["--ledger", "/x"])).code).toBe(2)
    expect((await run(["--agent-type", "k", "--until", "nope"])).code).toBe(2)
  })
})

describe("repo session-stats", () => {
  function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
    let out = ""
    let err = ""
    const streams: Streams = { stdout: (t) => void (out += t), stderr: (t) => void (err += t) }
    return main(["session-stats", ...args], streams).then((code) => ({ code, out, err }))
  }
  test("no --since: metrics only, exit 0", async () => {
    const { dir } = setup()
    const r = await run(["--dir", dir, "--root", dir])
    expect(r.code).toBe(0)
    expect(r.out).toContain("sessions 3")
    expect(r.out).toContain("metrics only")
  })
  test("<3 sessions: insufficient, exit 0", async () => {
    const { dir } = setup()
    const r = await run(["--dir", dir, "--root", dir, "--since", "2026-11-04"])
    expect(r.code).toBe(0)
    expect(r.out).toContain("insufficient sessions (2<3)")
  })
  test(">=3 sessions: threshold miss exits 1 with next: last", async () => {
    const { dir } = setup()
    const r = await run(["--dir", dir, "--root", dir, "--since", "2026-09-01"])
    expect(r.code).toBe(1)
    expect(r.out).toContain("FAIL piped-bun-test")
    expect(r.err.trim().split("\n").pop()).toBe("next: fix the offending rule or habit; see bun run repo status")
  })
  test("--json emits metrics and checks", async () => {
    const { dir } = setup()
    const r = await run(["--dir", dir, "--root", dir, "--since", "2026-09-01", "--json"])
    const doc: unknown = JSON.parse(r.out)
    expect(doc).toMatchObject({ evaluated: true, metrics: { sessions: 3 } })
  })
  test("overrides in window count toward per-session limit", async () => {
    const { dir } = setup()
    mkdirSync(join(dir, ".repo-logs"))
    const ts = "2026-11-05T00:00:00Z"
    writeFileSync(join(dir, ".repo-logs", "overrides.jsonl"), Array.from({ length: 7 }, () => JSON.stringify({ ruleId: "x", ts })).join("\n"))
    const r = await run(["--dir", dir, "--root", dir, "--since", "2026-09-01"])
    expect(r.out).toContain("FAIL hook-overrides")
  })
  test("bad --since is a usage error", async () => {
    expect((await run(["--since", "nope"])).code).toBe(2)
  })
})
