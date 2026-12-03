import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { preBash } from "../src/commands/hook.ts"
import { outlineCommand } from "../src/commands/outline.ts"
import { prepForRun } from "../src/commands/test.ts"
import { makeIo } from "../src/lib/output.ts"
import { resolveRoot } from "../src/lib/root.ts"
import {
  BUILD_ARGS,
  buildFailureDetail,
  gitTreeKey,
  installFresh,
  isLinkedWorktree,
  NO_PREP_MARKER,
  PREP_FAILURE_FILE,
  PREP_STAMP,
  prepOff,
  prepOffNote,
  prepPrefixFor,
  prepWorktree,
  worktreeRootOf,
  type PrepRunner,
} from "../src/lib/worktree.ts"

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/** A fixture checkout: `.git` as a file (linked worktree) or a dir (main checkout), a bun.lock and one package. */
function fixture(kind: "worktree" | "main"): string {
  const root = mkdtempSync(join(tmpdir(), "repo-worktree-"))
  dirs.push(root)
  if (kind === "worktree") writeFileSync(join(root, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n")
  else mkdirSync(join(root, ".git"))
  writeFileSync(join(root, "bun.lock"), "lock v1\n")
  mkdirSync(join(root, "packages", "tools", "src"), { recursive: true })
  writeFileSync(join(root, "packages", "tools", "package.json"), JSON.stringify({ name: "@x/tools" }))
  return root
}

/** Records calls; `bun install` creates node_modules like the real one. */
function fakeRunner(root: string, fail?: string): { run: PrepRunner; calls: string[] } {
  const calls: string[] = []
  const run: PrepRunner = async (cmd, args, prefix) => {
    calls.push(`${cmd.split("/").pop()} ${args.join(" ")}`)
    if (args[0] === "install") mkdirSync(join(root, "node_modules"), { recursive: true })
    return { code: fail !== undefined && prefix.includes(fail) ? 1 : 0, timedOut: false, log: `.repo-logs/verify-${prefix}.log` }
  }
  return { run, calls }
}

describe("worktree detection", () => {
  test("a .git file is a linked worktree; a .git dir or none is not", () => {
    expect(isLinkedWorktree(fixture("worktree"))).toBe(true)
    expect(isLinkedWorktree(fixture("main"))).toBe(false)
    expect(isLinkedWorktree(tmpdir())).toBe(false)
  })
  test("worktreeRootOf walks up from a subdir and stops at the nearest .git", () => {
    const wt = fixture("worktree")
    expect(worktreeRootOf(join(wt, "packages", "tools", "src"))).toBe(wt)
    expect(worktreeRootOf(join(fixture("main"), "packages"))).toBeUndefined()
  })
})

describe("prepWorktree", () => {
  test("main checkout: no install, no build (never touches the main node_modules or dist)", async () => {
    const main = fixture("main")
    const f = fakeRunner(main)
    expect(await prepWorktree(main, true, f.run)).toEqual({ ok: true, lines: [] })
    expect(f.calls).toEqual([])
  })
  test("worktree: installs from the lockfile once, then only builds", async () => {
    const wt = fixture("worktree")
    const f = fakeRunner(wt)
    expect(installFresh(wt)).toBe(false)
    const first = await prepWorktree(wt, true, f.run)
    expect(first.ok).toBe(true)
    expect(f.calls).toEqual(["bun install --frozen-lockfile", `turbo ${BUILD_ARGS.join(" ")}`])
    expect(installFresh(wt)).toBe(true)
    f.calls.length = 0
    await prepWorktree(wt, true, f.run)
    expect(f.calls).toEqual([`turbo ${BUILD_ARGS.join(" ")}`])
  })
  test("a changed bun.lock reinstalls", async () => {
    const wt = fixture("worktree")
    const f = fakeRunner(wt)
    await prepWorktree(wt, false, f.run)
    expect(f.calls).toEqual(["bun install --frozen-lockfile"])
    writeFileSync(join(wt, "bun.lock"), "lock v2\n")
    expect(installFresh(wt)).toBe(false)
  })
  test("builds every package, not only the one under test (tests import across packages)", () => {
    expect(BUILD_ARGS).toContain("--filter=./packages/*")
  })
  test("a failing build reports the turbo step", async () => {
    const wt = fixture("worktree")
    const r = await prepWorktree(wt, true, fakeRunner(wt, "build").run)
    expect(r.ok).toBe(false)
    expect(r.failed?.step).toStartWith("turbo run build")
  })
  test("a failing install reports the step and its log, and writes no stamp", async () => {
    const wt = fixture("worktree")
    const r = await prepWorktree(wt, true, fakeRunner(wt, "install").run)
    expect(r.ok).toBe(false)
    expect(r.failed?.step).toBe("bun install --frozen-lockfile")
    expect(r.failed?.log).toContain("worktree-install")
    expect(installFresh(wt)).toBe(false)
  })
})

/** An Io that captures stdout and stderr. */
function capture(): { io: ReturnType<typeof makeIo>; out: () => string; err: () => string } {
  let out = ""
  let err = ""
  return { io: makeIo(false, { stdout: (t) => void (out += t), stderr: (t) => void (err += t) }), out: () => out, err: () => err }
}

/** Give a fixture what prep provides: the install stamp and a dist for its one package. */
function prepare(wt: string): void {
  mkdirSync(join(wt, "node_modules"), { recursive: true })
  writeFileSync(join(wt, "node_modules", PREP_STAMP), `${createHash("sha256").update(readFileSync(join(wt, "bun.lock"))).digest("hex")}\n`)
  writeFileSync(join(wt, "packages", "tools", "package.json"), JSON.stringify({ name: "@x/tools", scripts: { build: "tsup" } }))
  mkdirSync(join(wt, "packages", "tools", "dist"), { recursive: true })
}

function markerOff(wt: string): void {
  mkdirSync(join(wt, ".repo-logs"), { recursive: true })
  writeFileSync(join(wt, NO_PREP_MARKER), "")
}

describe("prep switch (REPO_WORKTREE_PREP=off or the .repo-logs/no-prep marker)", () => {
  test("switch unset: prep installs and builds as before", async () => {
    const wt = fixture("worktree")
    const f = fakeRunner(wt)
    expect(prepOff(wt, {})).toBeUndefined()
    expect(prepOff(wt, { REPO_WORKTREE_PREP: "on" })).toBeUndefined()
    const r = await prepWorktree(wt, true, f.run, { env: {} })
    expect(r.ok).toBe(true)
    expect(f.calls).toEqual(["bun install --frozen-lockfile", `turbo ${BUILD_ARGS.join(" ")}`])
  })
  test("env off, unprepared worktree: no install, no build, the gaps are named", async () => {
    const wt = fixture("worktree")
    writeFileSync(join(wt, "packages", "tools", "package.json"), JSON.stringify({ name: "@x/tools", scripts: { build: "tsup" } }))
    const f = fakeRunner(wt)
    const r = await prepWorktree(wt, true, f.run, { env: { REPO_WORKTREE_PREP: "off" } })
    expect(f.calls).toEqual([])
    expect(r.ok).toBe(false)
    expect(r.off?.by).toBe("REPO_WORKTREE_PREP=off")
    expect(r.off?.gaps).toEqual(["no node_modules of its own from bun.lock", "no dist in 1 package(s): tools"])
    expect(installFresh(wt)).toBe(false)
  })
  test("marker off: same, and the marker is named as the switch", async () => {
    const wt = fixture("worktree")
    markerOff(wt)
    const f = fakeRunner(wt)
    const r = await prepWorktree(wt, true, f.run, { env: {} })
    expect(f.calls).toEqual([])
    expect(r.off?.by).toBe(".repo-logs/no-prep")
  })
  test("off, already prepared worktree: continues with one line and runs nothing", async () => {
    const wt = fixture("worktree")
    prepare(wt)
    markerOff(wt)
    const f = fakeRunner(wt)
    const r = await prepWorktree(wt, true, f.run, { env: {} })
    expect(f.calls).toEqual([])
    expect(r).toEqual({ ok: true, lines: ["worktree-prep: off (.repo-logs/no-prep): no install, no build; packages/* dist is not rebuilt after your edits"] })
  })
  test("prepForRun off + unprepared: exits 1, says what is missing and how to turn prep back on", async () => {
    const wt = fixture("worktree")
    const f = fakeRunner(wt)
    const c = capture()
    expect(await prepForRun(wt, c.io, 60, { env: { REPO_WORKTREE_PREP: "off" } }, f.run)).toBe(1)
    expect(f.calls).toEqual([])
    expect(c.err()).toContain("worktree-prep is off (REPO_WORKTREE_PREP=off) and this needs a prepared worktree: no node_modules of its own")
    expect(c.err()).toContain("still works: repo find, outline, scope, status")
    expect(c.err().trimEnd().split("\n").pop()).toBe(
      "next: when builds are allowed: remove .repo-logs/no-prep (and unset REPO_WORKTREE_PREP), then `bun run repo worktree-prep`",
    )
  })
  test("prepForRun off + prepared: continues (undefined) with the skip line", async () => {
    const wt = fixture("worktree")
    prepare(wt)
    const c = capture()
    expect(await prepForRun(wt, c.io, 60, { env: { REPO_WORKTREE_PREP: "off" } }, fakeRunner(wt).run)).toBeUndefined()
    expect(c.out()).toStartWith("worktree-prep: off (REPO_WORKTREE_PREP=off): no install, no build")
  })
  test("read-only commands run in an unprepared worktree with prep off", async () => {
    const wt = fixture("worktree")
    markerOff(wt)
    writeFileSync(join(wt, "packages", "tools", "src", "a.ts"), "export const marker = 1\n")
    const c = capture()
    expect(await outlineCommand.run(["packages/tools/src/a.ts", "--root", wt], c.io)).toBe(0)
    expect(c.out()).toContain("marker")
    expect(c.out() + c.err()).not.toContain("worktree-prep")
    expect(installFresh(wt)).toBe(false)
  })
  test("only test, verify and worktree-prep call prep: find, outline, scope, status and check never reach it", () => {
    const dir = join(resolveRoot(undefined), "tools", "repo", "src", "commands")
    const callers = readdirSync(dir).filter((f) => /\bprep(?:ForRun|Worktree)\(/.test(readFileSync(join(dir, f), "utf8")))
    expect(callers.sort()).toEqual(["test.ts", "verify.ts", "worktree-prep.ts"])
  })
})

describe("a failed prep build is reported once per tree state", () => {
  const LOG = [
    "@x/tools:build: src/index.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    "@x/tools:build: error: script \"build\" exited with code 1",
    " ERROR  @x/tools#build: command (/w/packages/tools) bun run build exited (1)",
    " Tasks:    3 successful, 4 total",
    "Failed:    @x/tools#build",
  ].join("\n")

  /** Fails the build and writes a turbo-style log the detail is read from. */
  function failingBuild(wt: string): { run: PrepRunner; calls: string[] } {
    const calls: string[] = []
    const run: PrepRunner = async (cmd, args, prefix) => {
      calls.push(`${cmd.split("/").pop()} ${args[0]}`)
      if (args[0] === "install") mkdirSync(join(wt, "node_modules"), { recursive: true })
      mkdirSync(join(wt, ".repo-logs"), { recursive: true })
      writeFileSync(join(wt, ".repo-logs", `verify-${prefix}.log`), LOG)
      return { code: prefix.includes("build") ? 1 : 0, timedOut: false, log: `.repo-logs/verify-${prefix}.log` }
    }
    return { run, calls }
  }

  test("buildFailureDetail names the failing package and its first error lines", () => {
    expect(buildFailureDetail(LOG)).toEqual({
      packages: ["@x/tools"],
      errors: ["@x/tools: src/index.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.", '@x/tools: error: script "build" exited with code 1'],
    })
    expect(buildFailureDetail("Tasks: 39 successful")).toEqual({ packages: [], errors: [] })
  })
  test("same tree state: the second run reports the recorded failure and builds nothing", async () => {
    const wt = fixture("worktree")
    const f = failingBuild(wt)
    const opts = { env: {}, treeKey: () => "k1" }
    const first = await prepWorktree(wt, true, f.run, opts)
    expect(first.failed?.packages).toEqual(["@x/tools"])
    expect(first.failed?.cached).toBeUndefined()
    expect(existsSync(join(wt, PREP_FAILURE_FILE))).toBe(true)
    f.calls.length = 0
    const second = await prepWorktree(wt, true, f.run, opts)
    expect(f.calls).toEqual([])
    expect(second.failed).toEqual({ ...first.failed, cached: true } as typeof second.failed)
  })
  test("a changed tree state, or force, builds again; a passing build clears the record", async () => {
    const wt = fixture("worktree")
    const f = failingBuild(wt)
    await prepWorktree(wt, true, f.run, { env: {}, treeKey: () => "k1" })
    f.calls.length = 0
    await prepWorktree(wt, true, f.run, { env: {}, treeKey: () => "k2" })
    expect(f.calls).toEqual(["turbo run"])
    f.calls.length = 0
    await prepWorktree(wt, true, f.run, { env: {}, treeKey: () => "k2", force: true })
    expect(f.calls).toEqual(["turbo run"])
    const ok = fakeRunner(wt)
    expect((await prepWorktree(wt, true, ok.run, { env: {}, treeKey: () => "k3" })).ok).toBe(true)
    expect(existsSync(join(wt, PREP_FAILURE_FILE))).toBe(false)
  })
  test("a timeout is not recorded (transient)", async () => {
    const wt = fixture("worktree")
    const run: PrepRunner = async (_c, args, prefix) => {
      if (args[0] === "install") mkdirSync(join(wt, "node_modules"), { recursive: true })
      const build = prefix.includes("build")
      return { code: build ? 1 : 0, timedOut: build, log: `.repo-logs/verify-${prefix}.log` }
    }
    expect((await prepWorktree(wt, true, run, { env: {}, treeKey: () => "k1" })).ok).toBe(false)
    expect(existsSync(join(wt, PREP_FAILURE_FILE))).toBe(false)
  })
  test("prepForRun prints the package, the error lines, the log and a next line; the replay says it was not re-run", async () => {
    const wt = fixture("worktree")
    const f = failingBuild(wt)
    const opts = { env: {}, treeKey: () => "k1" }
    const a = capture()
    expect(await prepForRun(wt, a.io, 60, opts, f.run)).toBe(1)
    expect(a.err()).toContain("✗ worktree-prep: packages/* build failed in @x/tools")
    expect(a.err()).toContain("error TS2322")
    expect(a.err()).toContain("log: .repo-logs/verify-worktree-build.log")
    expect(a.err()).not.toContain("not re-run")
    const b = capture()
    f.calls.length = 0
    expect(await prepForRun(wt, b.io, 60, opts, f.run)).toBe(1)
    expect(f.calls).toEqual([])
    expect(b.err()).toContain("not re-run: HEAD and the packages/* diff are unchanged since this build failed")
    expect(b.err().trimEnd().split("\n").pop()).toStartWith("next: fix the build of @x/tools")
  })
  test("gitTreeKey: undefined outside a real git tree (no record is kept); stable in this repo", () => {
    expect(gitTreeKey(fixture("worktree"))).toBeUndefined()
    const here = resolveRoot(undefined)
    expect(gitTreeKey(here)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe("hook: raw build/test in an uninstalled worktree gets worktree-prep first", () => {
  test("quoted text is not a command: the read-only search that ran a prep on 2026-12-03 is left alone", () => {
    const wt = fixture("worktree")
    expect(prepPrefixFor('cat .gitignore | /usr/bin/grep -n "repo\\|turbo"', wt)).toBeUndefined()
    expect(prepPrefixFor("/usr/bin/grep -a -rn 'bun test' tools", wt)).toBeUndefined()
    expect(prepPrefixFor('bun test packages/tools -t "turbo"', wt)).toContain("worktree-prep && bun test")
  })
  test("prep off: no prefix; the call runs as written with one line of advice", () => {
    const wt = fixture("worktree")
    const cmd = "bunx turbo run build --filter=@reactive-agents/observability"
    expect(prepPrefixFor(cmd, wt, { REPO_WORKTREE_PREP: "off" })).toBeUndefined()
    expect(prepOffNote(cmd, wt, { REPO_WORKTREE_PREP: "off" })).toContain("worktree-prep is off (REPO_WORKTREE_PREP=off): ran as written, no install, no build")
    expect(prepOffNote(cmd, wt, {})).toBeUndefined()
    expect(prepOffNote("git status", wt, { REPO_WORKTREE_PREP: "off" })).toBeUndefined()
    markerOff(wt)
    expect(prepPrefixFor(cmd, wt, {})).toBeUndefined()
    expect(prepOffNote(cmd, wt, {})).toContain(".repo-logs/no-prep")
  })
  test("preBash with prep off (session env, command prefix or marker): advice only, the command is not rewritten", () => {
    const cmd = "bunx turbo run build --filter=@reactive-agents/observability"
    const hook = (wt: string, command: string, env: Record<string, string>): { permissionDecision?: string; updatedInput?: unknown; additionalContext?: string } => {
      const out = preBash(resolveRoot(undefined), JSON.stringify({ cwd: wt, tool_input: { command } }), env)
      return (JSON.parse(out ?? "{}") as { hookSpecificOutput?: Record<string, never> }).hookSpecificOutput ?? {}
    }
    const marked = fixture("worktree")
    markerOff(marked)
    for (const h of [hook(fixture("worktree"), cmd, { REPO_WORKTREE_PREP: "off" }), hook(fixture("worktree"), `REPO_WORKTREE_PREP=off ${cmd}`, {}), hook(marked, cmd, {})]) {
      expect(h.updatedInput).toBeUndefined()
      expect(h.permissionDecision).toBeUndefined()
      expect(h.additionalContext).toContain("worktree-prep is off")
    }
  })
  test("prefixes turbo, tsc, bun test and bun run typecheck", () => {
    const wt = fixture("worktree")
    for (const cmd of ["bunx turbo run build --filter=@reactive-agents/observability", "bun test packages/tools", "bunx tsc --noEmit", "bun run --cwd packages/tools typecheck"])
      expect(prepPrefixFor(cmd, wt)).toBe(`bun ${JSON.stringify(join(wt, "tools", "repo", "src", "cli.ts"))} worktree-prep && ${cmd}`)
  })
  test("follows a leading cd into the worktree", () => {
    const wt = fixture("worktree")
    expect(prepPrefixFor(`cd ${wt}/packages/tools && bun test`, "/")).toContain("worktree-prep && cd ")
  })
  test("leaves alone: repo commands (they self-prep), other commands, the main checkout, an installed worktree", async () => {
    const wt = fixture("worktree")
    expect(prepPrefixFor("bun run repo verify packages/tools", wt)).toBeUndefined()
    expect(prepPrefixFor("bun run repo test packages/tools", wt)).toBeUndefined()
    expect(prepPrefixFor("git status", wt)).toBeUndefined()
    expect(prepPrefixFor("bunx turbo run build", fixture("main"))).toBeUndefined()
    expect(prepPrefixFor("bunx turbo run build", undefined)).toBeUndefined()
    await prepWorktree(wt, false, fakeRunner(wt).run)
    expect(prepPrefixFor("bunx turbo run build", wt)).toBeUndefined()
  })
  test("preBash returns the rewrite from the payload cwd", () => {
    const wt = fixture("worktree")
    const cmd = "bunx turbo run build --filter=@reactive-agents/observability"
    const out = preBash(resolveRoot(undefined), JSON.stringify({ cwd: wt, tool_input: { command: cmd, timeout: 60000 } }), {})
    const doc = JSON.parse(out ?? "{}") as { hookSpecificOutput?: { permissionDecision?: string; updatedInput?: { command?: string; timeout?: number } } }
    expect(doc.hookSpecificOutput?.permissionDecision).toBe("allow")
    expect(doc.hookSpecificOutput?.updatedInput?.command).toContain(`worktree-prep && ${cmd}`)
    expect(doc.hookSpecificOutput?.updatedInput?.timeout).toBe(180000)
  })
})
