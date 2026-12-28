import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  discoverTestFiles,
  groupFilesByWorkspace,
  parseShardSpec,
  partitionFiles,
  verifyShards,
  workspaceChunk,
} from "../../../scripts/test-shard.ts"

const REPO = resolve(import.meta.dir, "..", "..", "..")
const SCRIPT = join(REPO, "scripts", "test-shard.ts")

describe("parseShardSpec", () => {
  test("parses valid 1-based shard specs", () => {
    expect(parseShardSpec("1/5")).toEqual({ index: 1, total: 5 })
    expect(parseShardSpec("5/5")).toEqual({ index: 5, total: 5 })
    expect(parseShardSpec("1/1")).toEqual({ index: 1, total: 1 })
  })

  test("rejects malformed or out-of-range specs", () => {
    for (const bad of ["", "0/5", "6/5", "1/0", "a/5", "1/b", "1", "1/2/3"]) {
      expect(() => parseShardSpec(bad)).toThrow()
    }
  })
})

describe("discoverTestFiles & partitionFiles", () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })

  test("discovers Bun test files and skips ignored directories deterministically", () => {
    const root = mkdtempSync(join(tmpdir(), "test-shard-"))
    dirs.push(root)
    const files = [
      "packages/a/tests/one.test.ts",
      "packages/a/tests/two.test.tsx",
      "packages/b/src/three_test.ts",
      "packages/b/src/four.spec.js",
      "packages/b/src/not-a-test.ts",
      "node_modules/pkg/ignored.test.ts",
      "packages/a/dist/ignored.test.ts",
      "apps/web/.svelte-kit/ignored.test.ts",
      "apps/web/build/ignored.test.ts",
    ]
    for (const f of files) {
      const full = join(root, f)
      mkdirSync(resolve(full, ".."), { recursive: true })
      writeFileSync(full, "")
    }
    expect(discoverTestFiles(root)).toEqual([
      "packages/a/tests/one.test.ts",
      "packages/a/tests/two.test.tsx",
      "packages/b/src/four.spec.js",
      "packages/b/src/three_test.ts",
    ])
  })

  test("round-robin partitioning covers 100% with 0 overlap and 0 missing across 4, 5, and 6 shards", () => {
    const files = Array.from({ length: 23 }, (_, i) => `packages/p${i % 4}/t${String(i).padStart(2, "0")}.test.ts`).sort()
    for (const total of [4, 5, 6]) {
      const v = verifyShards(files, total)
      expect(v.ok).toBe(true)
      expect(v.missing).toEqual([])
      expect(v.duplicates).toEqual([])
      expect(v.shardCounts.reduce((a, b) => a + b, 0)).toBe(files.length)
      expect(Math.max(...v.shardCounts) - Math.min(...v.shardCounts)).toBeLessThanOrEqual(1)
    }
  })

  test("real repo 5-shard partition covers 100% of test files with 0 overlap and 0 missing", () => {
    const all = discoverTestFiles(REPO)
    expect(all.length).toBeGreaterThan(100)
    const v = verifyShards(all, 5)
    expect(v.ok).toBe(true)
    expect(v.missing).toEqual([])
    expect(v.duplicates).toEqual([])
    expect(Math.max(...v.shardCounts) - Math.min(...v.shardCounts)).toBeLessThanOrEqual(1)
    const s1 = partitionFiles(all, { index: 1, total: 5 })
    expect(s1.length).toBe(v.shardCounts[0])
  })

  test("CLI --verify 5 and --shard 1/5 --list succeed; invalid spec exits 2", () => {
    const ver = spawnSync("bun", [SCRIPT, "--verify", "5"], { cwd: REPO, encoding: "utf8" })
    expect(ver.status).toBe(0)
    expect(ver.stdout).toContain("missing=0, duplicates=0")

    const list = spawnSync("bun", [SCRIPT, "--shard", "1/5", "--list"], { cwd: REPO, encoding: "utf8" })
    expect(list.status).toBe(0)
    expect(list.stdout.trim().split("\n").length).toBeGreaterThan(100)

    const bad = spawnSync("bun", [SCRIPT, "--shard", "9/5", "--list"], { cwd: REPO, encoding: "utf8" })
    expect(bad.status).toBe(2)
  })
})

describe("workspaceChunk & groupFilesByWorkspace", () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })

  test("classifies packages, apps, tools, scripts, and root files into workspace chunks", () => {
    expect(workspaceChunk("packages/core/tests/a.test.ts")).toBe("packages/core")
    expect(workspaceChunk("./packages/core/tests/a.test.ts")).toBe("packages/core")
    expect(workspaceChunk("apps/docs/src/metrics.test.ts")).toBe("apps/docs")
    expect(workspaceChunk("tools/repo/tests/ci.test.ts")).toBe("tools/repo")
    expect(workspaceChunk("scripts/check.test.ts")).toBe("scripts")
    expect(workspaceChunk("scripts/sub/check.test.ts")).toBe("scripts")
    expect(workspaceChunk("root.test.ts")).toBe(".")
    expect(workspaceChunk("tests/smoke.test.ts")).toBe(".")
  })

  test("groups shard files preserving 100% coverage, zero duplicates, and deterministic chunk order", () => {
    const files = [
      "tools/repo/tests/b.test.ts",
      "apps/cli/tests/a.test.ts",
      "packages/core/tests/1.test.ts",
      "root.test.ts",
      "scripts/foo.test.ts",
      "packages/core/tests/2.test.ts",
      "packages/tools/tests/t.test.ts",
      "tools/repo/tests/a.test.ts",
    ]
    const groups = groupFilesByWorkspace(files)
    expect(groups).toEqual([
      { chunk: ".", files: ["root.test.ts"] },
      { chunk: "apps/cli", files: ["apps/cli/tests/a.test.ts"] },
      { chunk: "packages/core", files: ["packages/core/tests/1.test.ts", "packages/core/tests/2.test.ts"] },
      { chunk: "packages/tools", files: ["packages/tools/tests/t.test.ts"] },
      { chunk: "scripts", files: ["scripts/foo.test.ts"] },
      { chunk: "tools/repo", files: ["tools/repo/tests/b.test.ts", "tools/repo/tests/a.test.ts"] },
    ])
    const flattened = groups.flatMap((g) => g.files)
    expect(flattened.length).toBe(files.length)
    expect(new Set(flattened).size).toBe(files.length)
    expect([...flattened].sort()).toEqual([...files].sort())
  })

  test("real repo 5-shard grouping preserves 100% of each shard with zero duplicates", () => {
    const all = discoverTestFiles(REPO)
    const seenAcrossAll = new Set<string>()
    for (let index = 1; index <= 5; index++) {
      const shard = partitionFiles(all, { index, total: 5 })
      const groups = groupFilesByWorkspace(shard)
      const flattened = groups.flatMap((g) => g.files)
      expect(flattened.length).toBe(shard.length)
      expect(new Set(flattened).size).toBe(shard.length)
      expect([...flattened].sort()).toEqual([...shard].sort())
      for (const f of flattened) {
        expect(seenAcrossAll.has(f)).toBe(false)
        seenAcrossAll.add(f)
      }
    }
    expect(seenAcrossAll.size).toBe(all.length)
  })

  test("runs each workspace group in an isolated bun test process", () => {
    const root = mkdtempSync(join(tmpdir(), "test-shard-iso-"))
    dirs.push(root)
    mkdirSync(join(root, "packages/alpha/tests"), { recursive: true })
    mkdirSync(join(root, "packages/beta/tests"), { recursive: true })
    writeFileSync(
      join(root, "packages/alpha/tests/bleed.test.ts"),
      `import { expect, test } from "bun:test"\ntest("mutates global state", () => { (globalThis as Record<string, unknown>).__SHARD_BLEED__ = "leaked"; expect((globalThis as Record<string, unknown>).__SHARD_BLEED__).toBe("leaked") })\n`,
    )
    writeFileSync(
      join(root, "packages/beta/tests/clean.test.ts"),
      `import { expect, test } from "bun:test"\ntest("does not see alpha global state", () => { expect((globalThis as Record<string, unknown>).__SHARD_BLEED__).toBeUndefined() })\n`,
    )
    const res = spawnSync("bun", [SCRIPT, "--shard", "1/1", "--root", root], {
      cwd: REPO,
      encoding: "utf8",
    })
    expect(res.status).toBe(0)
    expect(res.stdout).toContain("across 2 workspace groups")
    expect(res.stdout).toContain("[packages/alpha]")
    expect(res.stdout).toContain("[packages/beta]")
  })

  test("continues running remaining workspace groups after a failure and reports failing groups", () => {
    const root = mkdtempSync(join(tmpdir(), "test-shard-fail-"))
    dirs.push(root)
    const marker = join(root, "beta-ran.txt")
    mkdirSync(join(root, "packages/alpha/tests"), { recursive: true })
    mkdirSync(join(root, "packages/beta/tests"), { recursive: true })
    writeFileSync(
      join(root, "packages/alpha/tests/fail.test.ts"),
      `import { expect, test } from "bun:test"\ntest("fails", () => { expect(1).toBe(2) })\n`,
    )
    writeFileSync(
      join(root, "packages/beta/tests/pass.test.ts"),
      `import { expect, test } from "bun:test"\nimport { writeFileSync } from "node:fs"\ntest("runs despite alpha failure", () => { writeFileSync(${JSON.stringify(marker)}, "ok"); expect(true).toBe(true) })\n`,
    )
    const res = spawnSync("bun", [SCRIPT, "--shard", "1/1", "--root", root], {
      cwd: REPO,
      encoding: "utf8",
    })
    expect(res.status).toBe(1)
    expect(existsSync(marker)).toBe(true)
    expect(res.stderr).toContain("packages/alpha")
    expect(res.stderr).toContain("1 of 2 workspace group(s) failed")
  })
})
