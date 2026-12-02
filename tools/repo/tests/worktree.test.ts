import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { preBash } from "../src/commands/hook.ts"
import { resolveRoot } from "../src/lib/root.ts"
import {
  BUILD_ARGS,
  installFresh,
  isLinkedWorktree,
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

describe("hook: raw build/test in an uninstalled worktree gets worktree-prep first", () => {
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
