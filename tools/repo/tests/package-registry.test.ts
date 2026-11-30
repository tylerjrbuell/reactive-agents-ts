// Run: bun run repo test tools/repo/tests/package-registry.test.ts
// The package-registry gate moves new-package registration failures (AGENTS.md tree, docs facts, stability tiers)
// from the full test suite into `repo check` (2026-11-30: docs-mcp and mcp-server failed only at pre-push).
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { main, type Streams } from "../src/cli.ts"
import { builtins, type BuiltinCtx } from "../src/lib/builtins.ts"
import type { CheckEntry } from "../src/lib/manifest.ts"
import { agentsTreeDrift, diskPackageNames, FACTS_SCRIPT, factsNext, treeBlock, treeNames } from "../src/lib/package-registry.ts"

const REPO = resolve(import.meta.dir, "..", "..", "..")
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const entry: CheckEntry = { id: "package-registry", script: "builtin:package-registry", scope: ["**"], stages: ["ci"], owner: "t", reviewBy: "2099-01-01" }
const ctx: BuiltinCtx = { today: "2026-11-30", commandNames: [] }
const run = (root: string) => builtins["package-registry"]?.(root, entry, ctx)

const agentsMd = (tree: string): string => `# X\n\n### Package Dependency Tree\n\n\`\`\`\n${tree}\n\`\`\`\n`
const FACTS_OK = `console.log("framework facts: committed file current, docs agree with code")\n`
const FACTS_NO_TIER = [
  `console.error("framework-facts.json is stale. Run: bun run --cwd apps/docs facts")`,
  `console.error('drift: packages: public package "new-thing" has no tier in src/data/stability.json')`,
  `process.exit(1)`,
].join("\n")

/** Temp repo: core plus the named extra packages, an AGENTS.md tree and a stand-in facts script. */
function fixture(o: { extra?: string[]; tree: string; facts?: string | null }): string {
  const root = mkdtempSync(join(tmpdir(), "repo-pkg-registry-"))
  dirs.push(root)
  const files: Record<string, string> = {
    "AGENTS.md": agentsMd(o.tree),
    "tools/repo/checks.json": JSON.stringify({ schemaVersion: 1, checks: [entry] }),
  }
  for (const dir of ["core", ...(o.extra ?? [])]) files[`packages/${dir}/package.json`] = JSON.stringify({ name: `@reactive-agents/${dir}` })
  if (o.facts !== null) files[FACTS_SCRIPT] = o.facts ?? FACTS_OK
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(root, p, ".."), { recursive: true })
    writeFileSync(join(root, p), c)
  }
  return root
}

function capture(): { s: Streams; out: () => string; err: () => string } {
  let o = ""
  let e = ""
  return { s: { stdout: (t) => void (o += t), stderr: (t) => void (e += t) }, out: () => o, err: () => e }
}

describe("AGENTS.md tree parse", () => {
  test("reads compact tree lines, notes and the bare umbrella names", () => {
    const names = treeNames("no deps: core, create-reactive-agent\nmemory, tools (note, x) <- core\nreactive-agents (public facade) <- runtime\n")
    expect([...names].sort()).toEqual(["@reactive-agents/core", "@reactive-agents/memory", "@reactive-agents/tools", "create-reactive-agent", "reactive-agents"])
  })
  test("throws when the heading anchor is gone instead of passing vacuously", () => {
    expect(() => treeBlock("# nothing here")).toThrow("Package Dependency Tree")
  })
  test("real repo: tree matches disk both ways", () => {
    expect(diskPackageNames(REPO).length).toBeGreaterThan(20)
    expect(agentsTreeDrift(REPO)).toEqual({ missing: [], dangling: [] })
  })
})

describe("package-registry builtin", () => {
  test("real repo passes", () => {
    const r = run(REPO)
    expect(r?.output).toContain("cover every package")
    expect(r?.ok).toBe(true)
  })
  test("a package missing from the AGENTS.md tree fails `check --all` with the fix as next:", async () => {
    const root = fixture({ extra: ["new-thing"], tree: "no deps: core" })
    const c = capture()
    expect(await main(["check", "--all", "--root", root], c.s)).toBe(1)
    const all = c.out() + c.err()
    expect(all).toContain("AGENTS.md dependency tree lacks on-disk package @reactive-agents/new-thing")
    expect(c.err().trimEnd().split("\n").at(-1)).toBe(
      'next: add new-thing to the AGENTS.md "### Package Dependency Tree" block as "<name> <- <its @reactive-agents deps>"',
    )
  })
  test("the same tree passes once the package is listed", () => {
    expect(run(fixture({ extra: ["new-thing"], tree: "no deps: core\nnew-thing <- core" }))?.ok).toBe(true)
  })
  test("a tree name with no package on disk fails", () => {
    const r = run(fixture({ tree: "no deps: core\nghost <- core" }))
    expect(r?.ok).toBe(false)
    expect(r?.output).toContain("names @reactive-agents/ghost")
    expect(r?.next).toContain("remove @reactive-agents/ghost")
  })
  test("stale facts and a missing stability tier fail, next names stability.json then the facts regen", () => {
    const r = run(fixture({ extra: ["new-thing"], tree: "no deps: core, new-thing", facts: FACTS_NO_TIER }))
    expect(r?.ok).toBe(false)
    expect(r?.output).toContain('"new-thing" has no tier')
    expect(r?.next).toBe(
      'add "new-thing": "<experimental|unstable|stable>" to packages in apps/docs/src/data/stability.json (match its README Stability line); then bun run --cwd apps/docs facts; then bun run --cwd apps/docs facts:check',
    )
  })
  test("fails closed when the facts script is gone", () => {
    const r = run(fixture({ tree: "no deps: core", facts: null }))
    expect(r?.ok).toBe(false)
    expect(r?.output).toContain("cannot run")
  })
  test("registered for pre-commit and ci, scoped to package manifests and AGENTS.md", () => {
    const checks = (JSON.parse(readFileSync(join(REPO, "tools/repo/checks.json"), "utf8")) as { checks: CheckEntry[] }).checks
    const e = checks.find((c) => c.id === "package-registry")
    expect(e?.stages).toEqual(["pre-commit", "ci"])
    expect(e?.scope).toEqual(expect.arrayContaining(["AGENTS.md", "packages/*/package.json", "apps/docs/src/data/**"]))
  })
})

describe("factsNext", () => {
  test("drift without a tier gap asks to fix it, then rerun the check", () => {
    expect(factsNext(["drift: rax foo not documented"])).toBe("fix the drift named above; then bun run --cwd apps/docs facts:check")
  })
})
