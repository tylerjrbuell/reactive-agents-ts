import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { main, type Streams } from "../src/cli.ts"
import { preBash } from "../src/commands/hook.ts"
import { describeRun, pruneRunLogs } from "../src/commands/test.ts"
import { fillBase } from "../src/lib/friction.ts"
import { mirrorRepo, REPO_ROOT } from "./mirror.ts"

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string): string => {
  const d = mkdtempSync(join(tmpdir(), p))
  dirs.push(d)
  return d
}

function capture(): { s: Streams; out: () => string; err: () => string } {
  let o = ""
  let e = ""
  return { s: { stdout: (t) => void (o += t), stderr: (t) => void (e += t) }, out: () => o, err: () => e }
}

function checksJson(checks: readonly object[]): string {
  return JSON.stringify({ schemaVersion: 1, checks })
}
const entry = (over: object): object => ({ scope: ["**"], stages: ["ci"], owner: "t", reviewBy: "2099-01-01", ...over })

function root(checks: string, files: Record<string, string> = {}): string {
  const r = tmp("repo-wave-")
  mkdirSync(join(r, "tools", "repo"), { recursive: true })
  writeFileSync(join(r, "tools", "repo", "checks.json"), checks)
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(r, p, ".."), { recursive: true })
    writeFileSync(join(r, p), c)
  }
  return r
}

describe("invalid repo input fails the check (exit 1), never exit 3", () => {
  test("malformed checks.json: exit 1, last line is next:", async () => {
    const r = root("{ not json")
    const c = capture()
    expect(await main(["check", "--all", "--root", r], c.s)).toBe(1)
    const lines = c.err().trim().split("\n")
    expect(lines[0]).toStartWith("tools/repo/checks.json is invalid:")
    expect(lines[lines.length - 1]).toBe("next: fix tools/repo/checks.json, then bun run repo check --all")
  })
  test("6ec74ba62: a catalog.json summary over 80 chars fails catalog-coverage (exit 1), naming the entry", async () => {
    const r = root(
      checksJson([entry({ id: "catalog-coverage", script: "builtin:catalog-coverage", stages: ["ci", "pre-commit"] })]),
      {
        "tools/repo/catalog.json": JSON.stringify({
          schemaVersion: 1,
          entries: [{ id: "long", script: "x", kind: "build", summary: "s".repeat(81), invoke: "bun run x" }],
        }),
        "package.json": JSON.stringify({ scripts: { x: "echo" } }),
      },
    )
    const c = capture()
    expect(await main(["check", "--all", "--stage", "pre-commit", "--root", r], c.s)).toBe(1)
    expect(c.out()).toContain("catalog-coverage errored: catalog.json: long.summary exceeds 80 chars")
    expect(c.err()).toContain("failed: catalog-coverage")
    expect(c.err().trim().split("\n").at(-1)).toBe("next: fix the input named above, then bun run repo check --only catalog-coverage")
  })
  test("a real check failure stays exit 1", async () => {
    const r = root(checksJson([entry({ id: "c", script: "scripts/check-c.sh" })]), { "scripts/check-c.sh": "exit 1\n" })
    const c = capture()
    expect(await main(["check", "--all", "--root", r], c.s)).toBe(1)
  })
})

describe("expiry never blocks hooks or pre-commit", () => {
  const stale = (): string =>
    root(checksJson([entry({ id: "c", script: "scripts/check-c.sh", stages: ["ci", "pre-commit"], reviewBy: "2020-01-01" })]), {
      "scripts/check-c.sh": "exit 0\n",
    })
  test("ci stage: fails", async () => {
    const c = capture()
    expect(await main(["check", "--all", "--root", stale()], c.s)).toBe(1)
    expect(c.err()).toContain("past reviewBy + 30 days")
  })
  test("pre-commit stage: one warn line, exit 0", async () => {
    const c = capture()
    expect(await main(["check", "--all", "--stage", "pre-commit", "--root", stale()], c.s)).toBe(0)
    expect(c.out()).toContain("warn: past reviewBy + 30 days: c")
  })
  test("real repo: manifest-expiry is CI only", async () => {
    const { loadChecks } = await import("../src/lib/manifest.ts")
    expect(loadChecks(REPO_ROOT).find((e) => e.id === "manifest-expiry")?.stages).toEqual(["ci"])
  })
})

describe("check --staged", () => {
  function git(cwd: string, args: string[], env: Record<string, string> = {}): void {
    const r = spawnSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8" })
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  }
  function repo(): string {
    const r = root(
      checksJson([
        entry({ id: "reasoning-gate", script: "scripts/check-r.sh", scope: ["packages/reasoning/src/**"], stages: ["pre-commit"] }),
      ]),
      { "scripts/check-r.sh": "exit 1\n", "packages/reasoning/src/a.ts": "1\n", "docs/x.md": "x\n" },
    )
    git(r, ["init", "-q"])
    git(r, ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"])
    git(r, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"])
    return r
  }
  test("an unstaged dirty reasoning file does not select reasoning gates", async () => {
    const r = repo()
    writeFileSync(join(r, "packages/reasoning/src/a.ts"), "2\n") // dirty, NOT staged
    writeFileSync(join(r, "docs/x.md"), "y\n")
    git(r, ["add", "docs/x.md"])
    const c = capture()
    expect(await main(["check", "--staged", "--stage", "pre-commit", "--root", r], c.s)).toBe(0)
    const d = capture()
    expect(await main(["check", "--changed", "--stage", "pre-commit", "--root", r], d.s)).toBe(1) // the working diff does select it
  })
  test("staging the reasoning file selects the gate", async () => {
    const r = repo()
    writeFileSync(join(r, "packages/reasoning/src/a.ts"), "2\n")
    git(r, ["add", "packages/reasoning/src/a.ts"])
    const c = capture()
    expect(await main(["check", "--staged", "--stage", "pre-commit", "--root", r], c.s)).toBe(1)
  })
  test("honors GIT_INDEX_FILE and ignores untracked files", async () => {
    const r = repo()
    const idx = join(tmp("repo-idx-"), "index")
    git(r, ["read-tree", "HEAD"], { GIT_INDEX_FILE: idx })
    writeFileSync(join(r, "packages/reasoning/src/new.ts"), "n\n") // untracked
    const before = process.env.GIT_INDEX_FILE
    process.env.GIT_INDEX_FILE = idx
    try {
      const c = capture()
      expect(await main(["check", "--staged", "--stage", "pre-commit", "--root", r], c.s)).toBe(0)
      git(r, ["add", "packages/reasoning/src/new.ts"], { GIT_INDEX_FILE: idx })
      const d = capture()
      expect(await main(["check", "--staged", "--stage", "pre-commit", "--root", r], d.s)).toBe(1)
    } finally {
      if (before === undefined) delete process.env.GIT_INDEX_FILE
      else process.env.GIT_INDEX_FILE = before
    }
  })
  test("--staged conflicts with --all", async () => {
    const c = capture()
    expect(await main(["check", "--staged", "--all"], c.s)).toBe(2)
  })
})

describe("pre-commit hook against the real repo", () => {
  const idx = join(tmp("repo-hookidx-"), "index")
  const env = { ...process.env, GIT_INDEX_FILE: idx }
  const sh = (cmd: string, args: string[], over: Record<string, string> = {}): { status: number | null; out: string } => {
    const r = spawnSync(cmd, args, { cwd: REPO_ROOT, env: { ...env, ...over }, encoding: "utf8" })
    return { status: r.status, out: `${r.stdout}${r.stderr}` }
  }
  test("clean index is silent and fast; unregistered staged script fails with next:; a crashing tool fails open", () => {
    expect(sh("git", ["read-tree", "HEAD"]).status).toBe(0)
    const t = performance.now()
    const clean = sh("bash", [".githooks/pre-commit"])
    expect(clean.status).toBe(0)
    expect(clean.out).toBe("")
    expect(performance.now() - t).toBeLessThan(1000 * (Number(process.env.REPO_BUDGET_FACTOR ?? "1") || 1))

    const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: REPO_ROOT, input: "#!/bin/bash\n", encoding: "utf8" }).stdout.trim()
    expect(sh("git", ["update-index", "--add", "--cacheinfo", `100755,${blob},scripts/zz-new.sh`]).status).toBe(0)
    const bad = sh("bash", [".githooks/pre-commit"])
    expect(bad.status).toBe(1)
    expect(bad.out).toContain("next: add scripts/zz-new.sh to tools/repo/catalog.json")

    const fake = tmp("repo-fakebun-")
    writeFileSync(join(fake, "bun"), "#!/bin/bash\nexit 7\n")
    chmodSync(join(fake, "bun"), 0o755)
    const logs = tmp("repo-precommit-logs-")
    const open = sh("bash", [".githooks/pre-commit"], { PATH: `${fake}:${process.env.PATH ?? ""}`, PRECOMMIT_LOG_DIR: logs })
    expect(open.status).toBe(0)
    expect(open.out).toContain("checks NOT run; commit allowed")
    expect(open.out.trim().split("\n").at(-1)).toBe("next: bun run repo check --staged --stage pre-commit")
    expect(readFileSync(join(logs, "precommit-skips.jsonl"), "utf8")).toContain('"rc":7')
  })
})

describe("pre-commit hook blocks the 6ec74ba62 case", () => {
  test("staged catalog.json with an 81-char summary: hook exits 1 with next:, no skip", () => {
    const r = tmp("repo-precommit-fixture-")
    cpSync(join(REPO_ROOT, "tools", "repo", "src"), join(r, "tools", "repo", "src"), { recursive: true })
    mkdirSync(join(r, ".githooks"))
    cpSync(join(REPO_ROOT, ".githooks", "pre-commit"), join(r, ".githooks", "pre-commit"))
    // Link the node_modules the CLI really resolves its deps from. In a git worktree under
    // .claude/worktrees/ that is the main checkout's (found by walking up), and
    // REPO_ROOT/node_modules can be missing or an empty dir holding only .cache.
    const deps = dirname(dirname(createRequire(join(REPO_ROOT, "tools", "repo", "src", "cli.ts")).resolve("yaml/package.json")))
    symlinkSync(deps, join(r, "node_modules"))
    writeFileSync(
      join(r, "tools", "repo", "checks.json"),
      checksJson([entry({ id: "catalog-coverage", script: "builtin:catalog-coverage", scope: ["tools/repo/catalog.json"], stages: ["ci", "pre-commit"] })]),
    )
    writeFileSync(
      join(r, "tools", "repo", "catalog.json"),
      JSON.stringify({ schemaVersion: 1, entries: [{ id: "docs-mcp", path: "x", kind: "build", summary: "s".repeat(81), invoke: "x" }] }),
    )
    const git = (...a: string[]): void => void spawnSync("git", ["-C", r, ...a], { encoding: "utf8" })
    git("init", "-q")
    git("add", "tools/repo/catalog.json", "tools/repo/checks.json")
    const env: Record<string, string | undefined> = { ...process.env, PRECOMMIT_LOG_DIR: join(r, "logs"), GIT_INDEX_FILE: undefined }
    const h = spawnSync("bash", [".githooks/pre-commit"], { cwd: r, env, encoding: "utf8" })
    const out = `${h.stdout}${h.stderr}`
    expect(h.status).toBe(1)
    expect(out).toContain("catalog-coverage errored: catalog.json: docs-mcp.summary exceeds 80 chars")
    expect(out).not.toContain("commit allowed")
    expect(out.trim().split("\n").at(-1)).toBe("next: fix the input named above, then bun run repo check --only catalog-coverage")
  })
})

describe("REPO_HOOKS=off prefix", () => {
  const payload = (command: string): string => JSON.stringify({ tool_input: { command } })
  test("prefix lets one piped bun test through; without it, denied", () => {
    const r = mirrorRepo()
    // `--bail` keeps it outside the rewritable shape, so the plain call is denied, not rewritten.
    expect(preBash(r, payload("bun test a --bail | tail -3"), {})).toContain("deny")
    expect(preBash(r, payload("REPO_HOOKS=off bun test a --bail | tail -3"), {})).toBeUndefined()
  })
})

describe("run log rotation", () => {
  test("keeps the newest N test-/verify- logs and never touches jsonl", () => {
    const d = tmp("repo-logs-")
    for (let i = 0; i < 60; i++) {
      const f = join(d, `${i % 2 === 0 ? "test" : "verify"}-${String(i).padStart(3, "0")}.log`)
      writeFileSync(f, "x")
      utimesSync(f, 1_000_000 + i, 1_000_000 + i)
    }
    writeFileSync(join(d, "denies.jsonl"), "{}\n")
    pruneRunLogs(d, 50)
    const left = readdirSync(d)
    expect(left.filter((f) => f.endsWith(".log")).length).toBe(50)
    expect(left).toContain("denies.jsonl")
    expect(left).not.toContain("test-000.log")
    expect(left).toContain("verify-059.log")
  })
})

describe("timeout output", () => {
  test("only fail, log; no counts", () => {
    const lines = describeRun({
      exit: 143,
      summary: { pass: null, fail: null, skip: null, errors: null, failures: [], details: {} },
      log: ".repo-logs/test-x.log",
      failed: true,
      timedOut: true,
      maxSeconds: 9,
    })
    expect(lines).toEqual(["fail: timeout after 9s", "log: .repo-logs/test-x.log"])
  })
})

describe("place hint by extension", () => {
  test("md -> wiki, ts -> package src, other -> no extension path", () => {
    const t = "create it in {where}"
    expect(fillBase(t, "note.md")).toContain("wiki/")
    expect(fillBase(t, "note.md")).not.toContain("packages/<name>/src")
    expect(fillBase(t, "scratch.ts")).toContain("packages/<name>/src/scratch.ts")
    expect(fillBase(t, "x.log")).not.toContain("src/")
    expect(fillBase(t, "x.log")).not.toContain("x.log")
  })
})

describe("scope path normalization", () => {
  test("absolute repo path works; outside path is labelled", async () => {
    const c = capture()
    expect(await main(["scope", join(REPO_ROOT, "tools/repo/src/cli.ts"), "/etc/hosts"], c.s)).toBe(0)
    expect(c.out()).toContain("owners:\n  tooling-warden")
    expect(c.out()).not.toContain("unowned")
    expect(c.out()).toContain("outside repo: /etc/hosts")
  })
  test("only outside paths", async () => {
    const c = capture()
    expect(await main(["scope", "/etc/hosts"], c.s)).toBe(0)
    expect(c.out().trim()).toBe("outside repo: /etc/hosts")
  })
})
