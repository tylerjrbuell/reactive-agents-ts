#!/usr/bin/env bun
/**
 * Deterministic test file sharding for CI (`bun test` across matrix chunks).
 *
 * Discovers every test file matching Bun's default test file convention under
 * the repo root, sorts them lexicographically (ASCII/codepoint order), and
 * assigns index `i` to shard `(i % total) + 1` (round-robin). Round-robin
 * spreads large packages evenly across all shards with zero overlap and zero
 * skipped files.
 *
 * Usage:
 *   bun scripts/test-shard.ts --shard 1/5
 *   bun scripts/test-shard.ts --shard 1/5 --list
 *   bun scripts/test-shard.ts --verify 5
 */

import { spawnSync } from "node:child_process"
import { readdirSync, type Dirent } from "node:fs"
import { join, relative, resolve, sep } from "node:path"

/** Bun's default test file naming convention (`*.test.*`, `*_test.*`, `*.spec.*`, `*_spec.*`). */
const TEST_FILE_RE = /(?:\.|_)(?:test|spec)\.[cm]?[jt]sx?$/

/** Directories never containing runnable repo tests. */
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".turbo",
  ".astro",
  ".svelte-kit",
  ".next",
  ".output",
  ".cache",
  ".repo-logs",
  ".wardens",
  "dist",
  "build",
  "coverage",
])

/** Parsed `--shard <index>/<total>` spec (1-based index). */
export interface ShardSpec {
  readonly index: number
  readonly total: number
}

/** Result of verifying a shard partitioning over all discovered test files. */
export interface ShardVerification {
  readonly ok: boolean
  readonly totalFiles: number
  readonly shardCounts: readonly number[]
  readonly missing: readonly string[]
  readonly duplicates: readonly string[]
}

/** A workspace chunk and its assigned test files within a shard. */
export interface WorkspaceGroup {
  readonly chunk: string
  readonly files: readonly string[]
}

/** Top-level directories whose immediate subdirectories are distinct workspaces. */
const WORKSPACE_ROOTS = new Set(["packages", "apps", "tools"])

/**
 * Classify a repo-relative POSIX test path into its workspace chunk
 * (`packages/<pkg>`, `apps/<app>`, `tools/<tool>`, `scripts`, or `.` root).
 */
export function workspaceChunk(file: string): string {
  const normalized = file.startsWith("./") ? file.slice(2) : file
  const parts = normalized.split("/")
  const top = parts[0]
  const sub = parts[1]
  if (top !== undefined && WORKSPACE_ROOTS.has(top) && sub !== undefined && parts.length >= 3) {
    return `${top}/${sub}`
  }
  if (top === "scripts" && parts.length >= 2) {
    return "scripts"
  }
  return "."
}

/**
 * Group a shard's test files by workspace chunk so each workspace runs in its
 * own `bun test` process (preventing cross-workspace module-mock bleed).
 * Preserves 100% of `files` with zero duplicates; chunks are sorted in
 * ASCII/codepoint order and file order within each chunk is preserved.
 */
export function groupFilesByWorkspace(files: readonly string[]): WorkspaceGroup[] {
  const byChunk = new Map<string, string[]>()
  for (const file of files) {
    const chunk = workspaceChunk(file)
    let list = byChunk.get(chunk)
    if (list === undefined) {
      list = []
      byChunk.set(chunk, list)
    }
    list.push(file)
  }
  const chunks = [...byChunk.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return chunks.map((chunk) => ({ chunk, files: byChunk.get(chunk) ?? [] }))
}

/**
 * Parse a 1-based shard spec (`<index>/<total>`, e.g. `1/5`).
 * Throws on malformed or out-of-range values.
 */
export function parseShardSpec(raw: string): ShardSpec {
  const m = /^(\d+)\/(\d+)$/.exec(raw.trim())
  if (m === null) throw new Error(`invalid shard spec "${raw}": expected <index>/<total> (e.g. 1/5)`)
  const index = Number(m[1])
  const total = Number(m[2])
  if (!Number.isInteger(total) || total < 1) throw new Error(`invalid shard total "${raw}": total must be >= 1`)
  if (!Number.isInteger(index) || index < 1 || index > total) {
    throw new Error(`invalid shard index "${raw}": index must be between 1 and ${total}`)
  }
  return { index, total }
}

/**
 * Recursively discover all test files under `root`, returned as sorted
 * repo-relative POSIX paths (ASCII/codepoint sort for cross-OS determinism).
 */
export function discoverTestFiles(root: string): string[] {
  const found: string[] = []
  const walk = (dir: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name))
      } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        const rel = relative(root, join(dir, entry.name))
        found.push(sep === "/" ? rel : rel.split(sep).join("/"))
      }
    }
  }
  walk(root)
  found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return found
}

/**
 * Return the deterministic subset of `files` belonging to `spec` (round-robin).
 * Assumes `files` is already sorted; preserves order.
 */
export function partitionFiles(files: readonly string[], spec: ShardSpec): string[] {
  const out: string[] = []
  for (let i = 0; i < files.length; i++) {
    if ((i % spec.total) + 1 === spec.index) {
      const f = files[i]
      if (f !== undefined) out.push(f)
    }
  }
  return out
}

/**
 * Verify that partitioning `files` into `total` shards covers 100% of `files`
 * with zero overlap and zero missing files.
 */
export function verifyShards(files: readonly string[], total: number): ShardVerification {
  if (!Number.isInteger(total) || total < 1) {
    throw new Error(`invalid shard total "${total}": must be a positive integer`)
  }
  const seen = new Map<string, number>()
  const shardCounts: number[] = []
  for (let index = 1; index <= total; index++) {
    const part = partitionFiles(files, { index, total })
    shardCounts.push(part.length)
    for (const f of part) seen.set(f, (seen.get(f) ?? 0) + 1)
  }
  const missing = files.filter((f) => !seen.has(f))
  const duplicates = [...seen.entries()].filter(([, count]) => count > 1).map(([f]) => f)
  const totalAssigned = shardCounts.reduce((a, b) => a + b, 0)
  const ok = missing.length === 0 && duplicates.length === 0 && totalAssigned === files.length
  return { ok, totalFiles: files.length, shardCounts, missing, duplicates }
}

function usage(): never {
  console.error("Usage: bun scripts/test-shard.ts --shard <index>/<total> [--list] [--root <dir>] [-- <bun test args...>]")
  console.error("       bun scripts/test-shard.ts --verify <total> [--root <dir>]")
  process.exit(2)
}

function main(argv: readonly string[]): void {
  let shardRaw: string | undefined
  let verifyRaw: string | undefined
  let root = process.cwd()
  let listOnly = false
  const extraArgs: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--") {
      extraArgs.push(...argv.slice(i + 1))
      break
    } else if (arg === "--shard") {
      shardRaw = argv[++i]
    } else if (arg?.startsWith("--shard=")) {
      shardRaw = arg.slice("--shard=".length)
    } else if (arg === "--verify") {
      verifyRaw = argv[++i]
    } else if (arg?.startsWith("--verify=")) {
      verifyRaw = arg.slice("--verify=".length)
    } else if (arg === "--root") {
      const next = argv[++i]
      if (next === undefined) usage()
      root = resolve(next)
    } else if (arg?.startsWith("--root=")) {
      root = resolve(arg.slice("--root=".length))
    } else if (arg === "--list") {
      listOnly = true
    } else if (arg === "-h" || arg === "--help") {
      usage()
    } else if (arg !== undefined) {
      extraArgs.push(arg)
    }
  }

  const allFiles = discoverTestFiles(root)

  if (verifyRaw !== undefined) {
    if (!/^\d+$/.test(verifyRaw)) {
      console.error(`test-shard: invalid --verify value "${verifyRaw}"`)
      process.exit(2)
    }
    const total = Number(verifyRaw)
    const v = verifyShards(allFiles, total)
    const counts = v.shardCounts.map((c, i) => `shard ${i + 1}/${total}=${c}`).join(", ")
    console.log(`test-shard verify (${total} shards): ${v.totalFiles} files (${counts}), missing=${v.missing.length}, duplicates=${v.duplicates.length}`)
    process.exit(v.ok ? 0 : 1)
  }

  if (shardRaw === undefined) usage()
  let spec: ShardSpec
  try {
    spec = parseShardSpec(shardRaw)
  } catch (e) {
    console.error(`test-shard: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(2)
  }

  const shardFiles = partitionFiles(allFiles, spec)
  if (listOnly) {
    for (const f of shardFiles) console.log(f)
    process.exit(0)
  }

  if (shardFiles.length === 0) {
    console.log(`test-shard ${spec.index}/${spec.total}: 0 of ${allFiles.length} test files (nothing to run)`)
    process.exit(0)
  }

  const groups = groupFilesByWorkspace(shardFiles)
  console.log(
    `test-shard ${spec.index}/${spec.total}: running ${shardFiles.length} of ${allFiles.length} test files across ${groups.length} workspace groups`,
  )

  const failures: Array<{ chunk: string; reason: string }> = []
  for (const group of groups) {
    console.log(`test-shard ${spec.index}/${spec.total} [${group.chunk}]: ${group.files.length} file(s)`)
    const fileArgs = group.files.map((f) => `./${f}`)
    const res = spawnSync("bun", ["test", ...extraArgs, ...fileArgs], {
      cwd: root,
      stdio: "inherit",
      env: process.env,
    })
    if (res.error !== undefined) {
      const reason = `spawn error: ${res.error.message}`
      console.error(`test-shard ${spec.index}/${spec.total} [${group.chunk}]: FAILED (${reason})`)
      failures.push({ chunk: group.chunk, reason })
    } else if (res.status !== 0) {
      const reason = res.signal !== null ? `killed by ${res.signal}` : `exit code ${res.status ?? 1}`
      console.error(`test-shard ${spec.index}/${spec.total} [${group.chunk}]: FAILED (${reason})`)
      failures.push({ chunk: group.chunk, reason })
    }
  }

  if (failures.length > 0) {
    const summary = failures.map((f) => `${f.chunk} (${f.reason})`).join(", ")
    console.error(
      `test-shard ${spec.index}/${spec.total}: ${failures.length} of ${groups.length} workspace group(s) failed: ${summary}`,
    )
    process.exit(1)
  }
  process.exit(0)
}

if (import.meta.main) {
  main(process.argv.slice(2))
}
