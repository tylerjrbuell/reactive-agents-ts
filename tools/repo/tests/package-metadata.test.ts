// Run: bun run repo test tools/repo/tests/package-metadata.test.ts
/**
 * Rules of scripts/check-package-metadata.ts: the fields and files a public package must
 * publish with (2026-12-03: v0.20.0 shipped 20 packages without licence text).
 */
import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { formatGap, metadataGaps, nodeRangesBelowFloor, repoGaps } from "../../../scripts/check-package-metadata.ts"

const REPO = resolve(import.meta.dir, "..", "..", "..")
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const DIR = "packages/good"
const good = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: "@x/good",
  description: "A good package",
  license: "MIT",
  homepage: "https://example.test/",
  bugs: { url: "https://example.test/issues" },
  repository: { type: "git", url: "https://example.test/repo.git", directory: DIR },
  files: ["dist", "README.md", "LICENSE"],
  engines: { node: ">=22.5.0", bun: ">=1.1.0" },
  ...extra,
})
const without = (key: string): Record<string, unknown> => {
  const { [key]: _dropped, ...rest } = good()
  return rest
}
const onDisk = (...present: string[]) => (rel: string) => present.includes(rel)
const all = onDisk("README.md", "LICENSE")
const lines = (pkg: unknown, exists = all, dir = DIR) => metadataGaps(dir, pkg, exists).map(formatGap)

describe("metadataGaps", () => {
  test("a complete public package has no gaps, with dist absent from disk", () => {
    expect(lines(good())).toEqual([])
  })

  test("a private package is skipped however bare it is", () => {
    expect(lines({ name: "@x/private", private: true }, onDisk())).toEqual([])
  })

  test("each missing field is one gap", () => {
    expect(lines(without("license"))).toEqual(["packages/good: license: missing"])
    expect(lines(good({ description: "  " }))).toEqual(["packages/good: description: missing"])
    expect(lines(without("homepage"))).toEqual(["packages/good: homepage: missing"])
    expect(lines(without("bugs"))).toEqual(["packages/good: bugs: missing (string or object with url)"])
    expect(lines(without("repository"))).toEqual(["packages/good: repository: missing"])
  })

  test("bugs may be a plain URL string", () => {
    expect(lines(good({ bugs: "https://example.test/issues" }))).toEqual([])
  })

  test("repository must be an object whose directory is the package path", () => {
    expect(lines(good({ repository: "github:x/y" }))).toEqual(["packages/good: repository: must be an object with url and directory"])
    expect(lines(good({ repository: { url: "https://example.test/repo.git" } }))).toEqual([
      'packages/good: repository.directory: missing (expected "packages/good")',
    ])
    expect(lines(good({ repository: { url: "https://example.test/repo.git", directory: "packages/other" } }))).toEqual([
      'packages/good: repository.directory: is "packages/other", expected "packages/good"',
    ])
  })

  test("a LICENSE named in files but absent on disk is one gap, not two", () => {
    expect(lines(good(), onDisk("README.md"))).toEqual(["packages/good: LICENSE: file missing on disk"])
  })

  test("README.md and LICENSE are required even when files omits them", () => {
    expect(lines(good({ files: ["dist"] }), onDisk())).toEqual([
      "packages/good: README.md: file missing on disk",
      "packages/good: LICENSE: file missing on disk",
    ])
  })

  test("named files must exist; build outputs and globs are not required", () => {
    const pkg = good({ files: ["dist", "ui/build", "bin", "./cjs-shim.cjs", "src/**/*.json", "!src/x", "README.md", "LICENSE"] })
    expect(lines(pkg)).toEqual(["packages/good: bin: file missing on disk", "packages/good: cjs-shim.cjs: file missing on disk"])
    expect(lines(pkg, onDisk("README.md", "LICENSE", "bin", "cjs-shim.cjs"))).toEqual([])
  })

  test("engines.node may not widen below Node 22.5", () => {
    expect(lines(good({ engines: { node: ">=22.5.0 || >=20.0.0" } }))).toEqual([
      'packages/good: engines.node: ">=20.0.0" allows Node below 22.5 (in ">=22.5.0 || >=20.0.0")',
    ])
    expect(lines(good({ engines: { bun: ">=1.1.0" } }))).toEqual([])
    expect(lines(without("engines"))).toEqual([])
  })
})

describe("nodeRangesBelowFloor", () => {
  test("ranges at or above 22.5 pass", () => {
    for (const r of [">=22.5.0", ">=22.5", "^22.5.0", ">=24", ">=22.5.0 || >=24.0.0", ">=22.12.0"]) expect(nodeRangesBelowFloor(r)).toEqual([])
  })

  test("ranges with a floor below 22.5, or no floor, are returned", () => {
    expect(nodeRangesBelowFloor(">=20.0.0")).toEqual([">=20.0.0"])
    expect(nodeRangesBelowFloor(">=22")).toEqual([">=22"])
    expect(nodeRangesBelowFloor(">=22.4.9 || ^18")).toEqual([">=22.4.9", "^18"])
    expect(nodeRangesBelowFloor("*")).toEqual(["*"])
    expect(nodeRangesBelowFloor("<25")).toEqual(["<25"])
  })
})

describe("repoGaps and the script", () => {
  function fixture(files: Record<string, unknown>): string {
    const root = mkdtempSync(join(tmpdir(), "repo-pkg-metadata-"))
    dirs.push(root)
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(join(root, p, ".."), { recursive: true })
      writeFileSync(join(root, p), typeof c === "string" ? c : JSON.stringify(c))
    }
    return root
  }
  const script = (root: string) => spawnSync("bun", [join(REPO, "scripts/check-package-metadata.ts"), root], { encoding: "utf8" })

  test("a clean tree passes and a private package adds no gap", () => {
    const root = fixture({
      "packages/good/package.json": good(),
      "packages/good/README.md": "# good\n",
      "packages/good/LICENSE": "MIT\n",
      "packages/internal/package.json": { name: "@x/internal", private: true },
    })
    expect(repoGaps(root)).toEqual({ gaps: [], packages: 2 })
    const r = script(root)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain("2 packages checked")
  })

  test("gaps print sorted, one per line, then a count, and exit 1", () => {
    const root = fixture({
      "packages/zed/package.json": { ...good(), repository: { url: "u", directory: "packages/zed" }, license: undefined },
      "packages/zed/README.md": "# zed\n",
      "packages/zed/LICENSE": "MIT\n",
      "apps/cli/package.json": { ...good(), repository: { url: "u", directory: "apps/cli" } },
      "apps/cli/README.md": "# cli\n",
    })
    const r = script(root)
    expect(r.status).toBe(1)
    expect(r.stdout.trim().split("\n")).toEqual([
      "apps/cli: LICENSE: file missing on disk",
      "packages/zed: license: missing",
      "check-package-metadata: 2 gaps in 2 of 2 packages",
      "Fix: add the named field or file in each package (copy the shape from packages/core), then rerun",
    ])
  })

  test("a tree with no packages fails closed", () => {
    const r = script(fixture({ "README.md": "x" }))
    expect(r.status).toBe(1)
    expect(r.stdout).toContain("found no package.json")
  })

  test("unparseable package.json is a gap, not a crash", () => {
    const root = fixture({ "packages/bad/package.json": "{ nope" })
    expect(repoGaps(root).gaps.map(formatGap)).toEqual(["packages/bad: package.json: not valid JSON"])
  })
})
