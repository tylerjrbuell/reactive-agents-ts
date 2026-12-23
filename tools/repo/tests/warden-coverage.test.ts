import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { builtins, type BuiltinCtx } from "../src/lib/builtins.ts"
import type { CheckEntry } from "../src/lib/manifest.ts"
import type { OwnershipEntry } from "../src/lib/ownership.ts"
import { checkWardenCoverage, parseWardenCoverage } from "../src/lib/warden-coverage.ts"

const row = (glob: string, owner: string | null): OwnershipEntry => ({
  glob,
  owner,
  ...(owner === null ? { reason: "no warden" } : {}),
  checks: [],
  docs: [],
})

const ENTRIES: readonly OwnershipEntry[] = [
  row("tools/repo/**", "tooling-warden"),
  row(".github/**", "tooling-warden"),
  row("packages/runtime/**", "runtime-warden"),
  row("packages/core/**", "core-warden"),
  row("packages/dual/**", "kernel-warden"),
  row("packages/dual/**", "harness-warden"),
  row("wiki/**", null),
]

const TABLE_HEAD = "| path | warden | report |\n|---|---|---|"
const body = (rows: string, unwarded = "none"): string =>
  `## Summary\n\nstuff\n\n## Warden coverage\n${TABLE_HEAD}\n${rows}\n\n### Unwarded edits\n${unwarded}\n\n## Related\n\nCloses #1\n`

const check = (changed: readonly string[], prBody: string) => checkWardenCoverage({ changed, body: prBody, entries: ENTRIES })

describe("checkWardenCoverage", () => {
  test("passes when every owned file has a row from its owner", () => {
    const r = check(
      ["tools/repo/src/lib/a.ts", "packages/core/src/x.ts"],
      body("| tools/repo/src/lib/a.ts | tooling-warden | completed (wg-1) |\n| packages/core/src/x.ts | core-warden | completed |"),
    )
    expect(r.ok).toBe(true)
    expect(r.output).toContain("2 owned")
  })

  test("fails when an owned change has no Warden coverage section", () => {
    const r = check(["tools/repo/src/lib/a.ts"], "## Summary\n\nno table here\n")
    expect(r.ok).toBe(false)
    expect(r.output).toContain("tools/repo/src/lib/a.ts")
    expect(r.output).toContain("tooling-warden")
    expect(r.output).toContain('no "## Warden coverage" section')
    expect(r.next).toContain("## Warden coverage")
  })

  test("fails naming the file and warden when one owned file is uncovered, and prints the row to paste", () => {
    const r = check(
      ["tools/repo/src/lib/a.ts", "packages/runtime/src/b.ts"],
      body("| tools/repo/src/lib/a.ts | tooling-warden | completed |"),
    )
    expect(r.ok).toBe(false)
    expect(r.output).toContain("packages/runtime/src/b.ts")
    expect(r.output).toContain("runtime-warden")
    expect(r.output).not.toContain("tools/repo/src/lib/a.ts")
    expect(r.output).toContain("| packages/runtime/src/ | runtime-warden | <UpwardReport status or id> |")
    expect(r.next).toContain("edit the PR body, CI re-runs on edit")
  })

  test("unowned-only and null-owner-only changes need no table", () => {
    expect(check(["README.md", "wiki/Hot.md", "unknown/dir/file.ts"], "no section at all").ok).toBe(true)
  })

  test("no changed files passes", () => {
    expect(check([], "").ok).toBe(true)
  })

  test("an owned file under Unwarded edits fails even when a row also covers it", () => {
    const r = check(
      ["tools/repo/src/lib/a.ts"],
      body("| tools/repo/src/lib/a.ts | tooling-warden | completed |", "- tools/repo/src/lib/a.ts (hot-fix)"),
    )
    expect(r.ok).toBe(false)
    expect(r.output).toContain("tools/repo/src/lib/a.ts")
    expect(r.output).toContain("Unwarded edits")
  })

  test("Unwarded edits: none, a dash and an empty section all pass; bold label line works", () => {
    const rows = "| tools/repo/ | tooling-warden | completed |"
    for (const u of ["none", "None", "-", "", "- none"]) expect(check(["tools/repo/a.ts"], body(rows, u)).ok).toBe(true)
    const bold = `## Warden coverage\n${TABLE_HEAD}\n${rows}\n\n**Unwarded edits:** none\n`
    expect(check(["tools/repo/a.ts"], bold).ok).toBe(true)
    const boldItem = `## Warden coverage\n${TABLE_HEAD}\n${rows}\n\n**Unwarded edits:**\n- tools/repo/a.ts (skipped)\n`
    expect(check(["tools/repo/a.ts"], boldItem).ok).toBe(false)
  })

  test("a row naming the wrong warden does not cover the file", () => {
    const r = check(["packages/runtime/src/b.ts"], body("| packages/runtime/src/b.ts | core-warden | completed |"))
    expect(r.ok).toBe(false)
    expect(r.output).toContain("packages/runtime/src/b.ts")
    expect(r.output).toContain("core-warden")
    expect(r.output).toContain("runtime-warden")
  })

  test("a directory-prefix row (with or without trailing slash) covers children; a glob row too", () => {
    const files = ["tools/repo/src/lib/a.ts", "tools/repo/tests/b.test.ts"]
    expect(check(files, body("| tools/repo/ | tooling-warden | completed |")).ok).toBe(true)
    expect(check(files, body("| tools/repo | tooling-warden | completed |")).ok).toBe(true)
    expect(check(files, body("| `tools/repo/**` | `tooling-warden` | completed |")).ok).toBe(true)
  })

  test("a sibling-prefix path is not covered by a directory row", () => {
    const r = check(["packages/runtime/src/a.ts"], body("| packages/run | runtime-warden | completed |"))
    expect(r.ok).toBe(false)
  })

  test("any one of several owners satisfies a multi-owner file", () => {
    expect(check(["packages/dual/a.ts"], body("| packages/dual/ | harness-warden | completed |")).ok).toBe(true)
    const wrong = check(["packages/dual/a.ts"], body("| packages/dual/ | core-warden | completed |"))
    expect(wrong.ok).toBe(false)
    expect(wrong.output).toContain("harness-warden")
    expect(wrong.output).toContain("kernel-warden")
  })

  test("deleted files count: a path the diff lists is checked whether or not it exists", () => {
    expect(check(["packages/core/src/gone.ts"], "").ok).toBe(false)
  })

  test("HTML comments are stripped: the template example row does not count as evidence", () => {
    const prBody = `## Warden coverage\n${TABLE_HEAD}\n<!-- | tools/repo/ | tooling-warden | completed | -->\n\n### Unwarded edits\nnone\n`
    expect(check(["tools/repo/a.ts"], prBody).ok).toBe(false)
  })

  test("an unterminated HTML comment hides the rest of the body", () => {
    const prBody = `## Warden coverage\n${TABLE_HEAD}\n<!-- oops\n| tools/repo/ | tooling-warden | completed |\n`
    expect(check(["tools/repo/a.ts"], prBody).ok).toBe(false)
  })

  test("malformed table: bad column count fails and names the line", () => {
    const r = check(["tools/repo/a.ts"], body("| tools/repo/ | tooling-warden |"))
    expect(r.ok).toBe(false)
    expect(r.output).toContain("malformed")
    expect(r.output).toContain("| tools/repo/ | tooling-warden |")
  })

  test("malformed table: placeholder report fails", () => {
    for (const p of ["tbd", "TODO", "-", "?", "n/a", "<status>"]) {
      const r = check(["tools/repo/a.ts"], body(`| tools/repo/ | tooling-warden | ${p} |`))
      expect(r.ok).toBe(false)
      expect(r.output).toContain("placeholder")
    }
  })

  test("malformed table: empty cell, wrong header width and missing separator fail", () => {
    expect(check(["tools/repo/a.ts"], body("| tools/repo/ |  | completed |")).ok).toBe(false)
    const wide = `## Warden coverage\n| path | warden | report | extra |\n|---|---|---|---|\n| tools/repo/ | tooling-warden | completed |\n`
    const w = check(["tools/repo/a.ts"], wide)
    expect(w.ok).toBe(false)
    expect(w.output).toContain("header")
    const noSep = `## Warden coverage\n| path | warden | report |\n| tools/repo/ | tooling-warden | completed |\n`
    expect(check(["tools/repo/a.ts"], noSep).ok).toBe(false)
  })

  test("a malformed table does not fail a change that owns nothing", () => {
    expect(check(["README.md"], body("| bad |")).ok).toBe(true)
  })

  test("heading level and case are free; the section ends at the next same-or-higher heading", () => {
    const prBody = `### warden COVERAGE\n${TABLE_HEAD}\n| tools/repo/ | tooling-warden | completed |\n\n### Notes\n| packages/core/ | core-warden | completed |\n`
    expect(check(["tools/repo/a.ts"], prBody).ok).toBe(true)
    expect(check(["packages/core/a.ts"], prBody).ok).toBe(false)
  })

  test("CRLF bodies parse", () => {
    const prBody = body("| tools/repo/ | tooling-warden | completed |").replace(/\n/g, "\r\n")
    expect(check(["tools/repo/a.ts"], prBody).ok).toBe(true)
  })

  test("failure output stays bounded for a large change", () => {
    const files = Array.from({ length: 200 }, (_, i) => `packages/runtime/src/f${i}.ts`)
    const r = check(files, "")
    expect(r.ok).toBe(false)
    expect(r.output.split("\n").length).toBeLessThan(80)
    expect(r.output).toContain("200")
  })
})

describe("parseWardenCoverage", () => {
  test("reads rows, unwarded items and reports absence", () => {
    const p = parseWardenCoverage(body("| `tools/repo/` | tooling-warden | completed (wg-1) |", "- a/b.ts (why)\n- `c/d.ts`: skipped"))
    expect(p.present).toBe(true)
    expect(p.rows).toEqual([{ path: "tools/repo/", warden: "tooling-warden", report: "completed (wg-1)" }])
    expect(p.unwarded).toEqual(["a/b.ts", "c/d.ts"])
    expect(p.malformed).toEqual([])
    expect(parseWardenCoverage("nothing").present).toBe(false)
  })

  test("ignores pipe tables inside Unwarded edits and other subheadings", () => {
    const prBody = [
      "## Warden coverage",
      TABLE_HEAD,
      "| tools/repo/ | tooling-warden | completed |",
      "",
      "### Unwarded edits",
      "| file | reason |",
      "|---|---|",
      "| none | all covered |",
      "",
      "### Notes",
      "| check | result |",
      "|---|---|",
      "| actionlint | pass |",
    ].join("\n")
    const parsed = parseWardenCoverage(prBody)
    expect(parsed.rows).toEqual([{ path: "tools/repo/", warden: "tooling-warden", report: "completed" }])
    expect(parsed.unwarded).toEqual([])
    expect(parsed.malformed).toEqual([])
    expect(check(["tools/repo/src/lib/warden-coverage.ts"], prBody).ok).toBe(true)
  })
})

describe("PR template", () => {
  const template = readFileSync(join(import.meta.dir, "..", "..", "..", ".github", "PULL_REQUEST_TEMPLATE.md"), "utf8")

  test("an untouched template parses clean: section present, no rows, no unwarded items, nothing malformed", () => {
    expect(parseWardenCoverage(template)).toEqual({ present: true, rows: [], unwarded: [], malformed: [] })
  })

  test("an untouched template fails a PR that changes owned files and passes one that changes none", () => {
    expect(check(["tools/repo/a.ts"], template).ok).toBe(false)
    expect(check(["README.md"], template).ok).toBe(true)
  })
})

describe("warden-coverage builtin", () => {
  const dirs: string[] = []
  const saved = { b: process.env.PR_BASE_SHA, h: process.env.PR_HEAD_SHA, body: process.env.PR_BODY }
  const restore = (k: "PR_BASE_SHA" | "PR_HEAD_SHA" | "PR_BODY", v: string | undefined): void => {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  afterEach(() => {
    restore("PR_BASE_SHA", saved.b)
    restore("PR_HEAD_SHA", saved.h)
    restore("PR_BODY", saved.body)
  })
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })
  const ctx: BuiltinCtx = { today: "2026-12-15", commandNames: [] }
  const entry = { id: "warden-coverage", script: "builtin:warden-coverage" } as CheckEntry
  const run = (root: string) => (builtins["warden-coverage"] as (typeof builtins)[string])(root, entry, ctx)
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim()
  const put = (root: string, rel: string, text: string): void => {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), text)
  }

  function fixture(): { root: string; base: string; head: string } {
    const root = mkdtempSync(join(tmpdir(), "repo-warden-coverage-"))
    dirs.push(root)
    git(root, "init", "-q", "-b", "main")
    put(root, "tools/repo/ownership.json", JSON.stringify({ schemaVersion: 1, entries: ENTRIES }))
    put(root, "packages/core/src/a.ts", "export const a = 1\n")
    put(root, "wiki/n.md", "x\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "base")
    const base = git(root, "rev-parse", "HEAD")
    put(root, "packages/core/src/a.ts", "export const a = 2\n")
    put(root, "wiki/n.md", "y\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "head")
    return { root, base, head: git(root, "rev-parse", "HEAD") }
  }

  test("skips with a clear message when there is no PR context", () => {
    delete process.env.PR_BASE_SHA
    const r = run(fixture().root)
    expect(r.ok).toBe(true)
    expect(r.output).toContain("skipped")
    expect(r.output).toContain("PR_BASE_SHA")
  })

  test("fails on an owned change with no evidence, passes once the PR body has the row", () => {
    const f = fixture()
    process.env.PR_BASE_SHA = f.base
    process.env.PR_HEAD_SHA = f.head
    process.env.PR_BODY = ""
    const bad = run(f.root)
    expect(bad.ok).toBe(false)
    expect(bad.output).toContain("packages/core/src/a.ts")
    expect(bad.output).toContain("core-warden")
    expect(bad.next).toContain("## Warden coverage")
    process.env.PR_BODY = body("| packages/core/ | core-warden | completed (wg-9) |")
    expect(run(f.root).ok).toBe(true)
  })

  test("an unset PR_BODY counts as an empty body", () => {
    const f = fixture()
    process.env.PR_BASE_SHA = f.base
    delete process.env.PR_BODY
    expect(run(f.root).ok).toBe(false)
  })

  test("a bad base sha fails closed with a fetch-depth hint", () => {
    const f = fixture()
    process.env.PR_BASE_SHA = "0000000000000000000000000000000000000000"
    const r = run(f.root)
    expect(r.ok).toBe(false)
    expect(r.next).toContain("fetch-depth")
  })
})
