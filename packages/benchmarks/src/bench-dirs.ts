/**
 * Per-cell benchmark temp dirs (`ra-bench-<pid>-*`, or the pinned
 * `ra-bench-seed<seed>-<task>` of a seeded run) under `os.tmpdir()`, how a run
 * opens one, and the sweep that removes ones leaked by killed/crashed runs
 * without touching a concurrent session's live fixtures.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { localDateOf, seedForRun, seededWorkDir, withRunSeed } from "./seed.js"

/** Prefix of a per-cell temp dir owned by this process: `ra-bench-<pid>-`. */
export const benchRunDirPrefix = (pid: number = process.pid): string => `ra-bench-${pid}-`

/** Directory prefixes recognized as ephemeral benchmark run dirs (current + legacy). */
const BENCH_DIR_PREFIXES = ["ra-bench-", ".bench-run-"] as const

const isBenchDirName = (name: string): boolean => BENCH_DIR_PREFIXES.some((p) => name.startsWith(p))

/** Legacy dirs (no owner pid in the name) are swept only once this old. */
const LEGACY_BENCH_DIR_MAX_AGE_MS = 6 * 60 * 60 * 1000

/** Whether `pid` names a live process (EPERM still means it exists). */
const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * Whether an ephemeral benchmark dir is stale: its owner pid is dead, or
 * (legacy/seeded name without a pid) it is older than {@link LEGACY_BENCH_DIR_MAX_AGE_MS}.
 * A dir owned by a live process (a concurrent session) is never stale.
 */
const isStaleBenchDir = (baseDir: string, name: string, now: number): boolean => {
  const owner = /^(?:ra-bench-|\.bench-run-)(\d+)-/.exec(name)
  if (owner) return !pidAlive(Number(owner[1]))
  try {
    return now - statSync(join(baseDir, name)).mtimeMs > LEGACY_BENCH_DIR_MAX_AGE_MS
  } catch {
    return false
  }
}

/**
 * Remove leftover `ra-bench-*` and legacy `.bench-run-*` temp dirs from prior
 * killed/crashed runs. Only dirs whose owning process is gone are removed, so
 * two sessions sharing a base dir never delete each other's live fixtures.
 * Best-effort — swallows all errors so cleanup never aborts a benchmark.
 */
export function cleanupStaleBenchDirs(baseDir: string = tmpdir()): number {
  let removed = 0
  const now = Date.now()
  try {
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      if (entry.isDirectory() && isBenchDirName(entry.name) && isStaleBenchDir(baseDir, entry.name, now)) {
        try {
          rmSync(join(baseDir, entry.name), { recursive: true, force: true })
          removed++
        } catch {
          /* ignore a single dir we can't remove (in-use by a live run, perms) */
        }
      }
    }
  } catch {
    /* readdir failed (dir gone?) — nothing to sweep */
  }
  return removed
}

/** One run's work dir plus its seed scope (see `seed.ts`). */
export interface RunDir {
  /** Absolute work dir; fixture tasks name it in the task text. */
  readonly dir: string
  /** Run a dispatch under this run's decoding seed (no seed: runs it untouched). */
  readonly run: <T>(fn: () => Promise<T>) => Promise<T>
  /** RunScore fields for a seeded run (`seed`, `workDir`, `promptDate`); `{}` unseeded. */
  readonly fields: { readonly seed?: number; readonly workDir?: string; readonly promptDate?: string }
}

/**
 * Open the work dir for repeat `runIndex` of a cell under `baseDir` (defaults
 * to `os.tmpdir()`). Unseeded: a fresh pid-scoped random dir (`ra-bench-<pid>-*`).
 * Seeded (`seedBase` set): seed `seedBase + runIndex` and a pinned dir, so arm A
 * run i and arm B run i send the same task text and decode with the same seed.
 */
export function openRunDir(
  baseDir: string = tmpdir(),
  seedBase: number | undefined = undefined,
  runIndex: number = 0,
  taskId: string = "",
): RunDir {
  const seed = seedForRun(seedBase, runIndex)
  if (seed === undefined) {
    return { dir: mkdtempSync(join(baseDir, benchRunDirPrefix())), run: (fn) => fn(), fields: {} }
  }
  const dir = seededWorkDir(baseDir, seed, taskId)
  return { dir, run: (fn) => withRunSeed(seed, fn), fields: { seed, workDir: dir, promptDate: localDateOf() } }
}
