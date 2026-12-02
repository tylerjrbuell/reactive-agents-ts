import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { builtins } from "../src/lib/builtins.ts"
import { githubSlug, mainLinks, scanMainLinks } from "../src/lib/docs-main-links.ts"
import type { CheckEntry } from "../src/lib/manifest.ts"
import { resolveRoot } from "../src/lib/root.ts"

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const REPO = "https://github.com/acme/widgets"

function git(root: string, ...args: string[]): void {
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" })
}

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

/**
 * origin/main has wiki/a.md and src/dir/; origin/dev also has wiki/b.md. The docs page links to all of them,
 * to a path on neither, and to another repo's main (ignored).
 */
function fixture(opts: { remote?: string; main?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "repo-main-links-"))
  dirs.push(root)
  git(root, "init", "-q", "-b", "work")
  if (opts.remote !== "none") git(root, "remote", "add", "origin", opts.remote ?? `${REPO}.git`)
  put(root, "wiki/a.md", "a\n")
  put(root, "src/dir/x.ts", "x\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "main")
  if (opts.main !== false) git(root, "update-ref", "refs/remotes/origin/main", "HEAD")
  put(root, "wiki/b.md", "b\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "dev")
  git(root, "update-ref", "refs/remotes/origin/dev", "HEAD")
  put(
    root,
    "apps/docs/src/content/docs/page.md",
    [
      `ok: [a](${REPO}/blob/main/wiki/a.md#top) and [dir](${REPO}/tree/main/src/dir/).`,
      `dev only: ${REPO}/blob/main/wiki/b.md`,
      `nowhere: <${REPO}/blob/main/gone.md>`,
      "other repo: https://github.com/someone/else/blob/main/nothing.md",
    ].join("\n"),
  )
  put(root, "README.md", `[x](${REPO.replace("acme", "ACME")}/blob/main/wiki/b.md)\n`)
  put(root, "wiki/notes.md", `not scanned: ${REPO}/blob/main/gone.md\n`)
  return root
}

const entry = { id: "docs-main-links", script: "builtin:docs-main-links", scope: [], stages: [], owner: "x", reviewBy: "2099-01-01" } as unknown as CheckEntry
const ctx = { today: "2026-12-02", commandNames: [] }
const run = (root: string) => builtins["docs-main-links"]?.(root, entry, ctx)

describe("docs-main-links: parsing", () => {
  test("githubSlug reads https and ssh remotes, lowercase", () => {
    expect(githubSlug("https://github.com/Acme/Widgets.git")).toBe("acme/widgets")
    expect(githubSlug("git@github.com:acme/widgets.git\n")).toBe("acme/widgets")
    expect(githubSlug("https://gitlab.com/acme/widgets.git")).toBeUndefined()
  })
  test("mainLinks drops anchors, trailing punctuation and other repos; keeps 1-based lines", () => {
    const text = `x\nsee ${REPO}/blob/main/a%20b.md#h, and ${REPO}/tree/main/dir/.\nhttps://github.com/o/r/blob/main/z.md`
    expect(mainLinks(text, "acme/widgets").map((l) => [l.line, l.path])).toEqual([
      [2, "a b.md"],
      [2, "dir"],
    ])
  })
})

describe("docs-main-links: the 2026-12-02 class (blob/main link to a dev-only file)", () => {
  test("fails with file:line on each path absent on origin/main; suggests blob/dev only where dev has it", () => {
    const r = run(fixture())
    expect(r?.ok).toBe(false)
    expect(r?.output).toContain("apps/docs/src/content/docs/page.md:2: wiki/b.md is not on origin/main (exists on origin/dev: use blob/dev)")
    expect(r?.output).toContain("apps/docs/src/content/docs/page.md:3: gone.md is not on origin/main (not on origin/dev either")
    expect(r?.output).toContain("README.md:1: wiki/b.md")
    expect(r?.output).not.toContain("wiki/a.md")
    expect(r?.output).not.toContain("src/dir")
    expect(r?.output).not.toContain("nothing.md")
    expect(r?.output).not.toContain("wiki/notes.md")
    expect(r?.next).toContain("blob/dev")
  })
  test("passes once the links are fixed", () => {
    const root = fixture()
    put(root, "apps/docs/src/content/docs/page.md", `[a](${REPO}/blob/main/wiki/a.md) [b](${REPO}/blob/dev/wiki/b.md)\n`)
    put(root, "README.md", "no links\n")
    const r = run(root)
    expect(r?.ok).toBe(true)
    expect(r?.output).toContain("1 blob/main links")
  })
  test("skips cleanly (passes) without origin/main, without origin, or with a non-GitHub origin", () => {
    expect(run(fixture({ main: false }))).toEqual({ ok: true, output: "skip: no origin/main ref (git fetch origin main to enable)" })
    expect(run(fixture({ remote: "none" }))?.output).toBe("skip: no origin remote")
    expect(run(fixture({ remote: "https://gitlab.com/acme/widgets.git" }))?.output).toBe("skip: origin is not a GitHub remote")
  })
  test("fast: one scan of a fixture stays well under 1 s", () => {
    const root = fixture()
    const t0 = performance.now()
    scanMainLinks(root)
    expect(performance.now() - t0).toBeLessThan(1000)
  })
})

describe("docs-main-links: pinned in the gate registry", () => {
  test("checks.json registers the builtin on pre-commit and ci, and the builtin exists", () => {
    const doc = JSON.parse(readFileSync(join(resolveRoot(undefined), "tools", "repo", "checks.json"), "utf8")) as { checks: CheckEntry[] }
    const c = doc.checks.find((x) => x.id === "docs-main-links")
    expect(c?.script).toBe("builtin:docs-main-links")
    expect(c?.stages).toEqual(expect.arrayContaining(["pre-commit", "ci"]))
    expect(c?.scope).toEqual(expect.arrayContaining(["apps/docs/src/content/**", "apps/docs/skills/**", "README.md"]))
    expect(typeof builtins["docs-main-links"]).toBe("function")
  })
})
