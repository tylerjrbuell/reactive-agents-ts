/**
 * Lanes: one row per git worktree of this repo, so parallel sessions see who holds what before
 * editing. A "lane" is one worktree with its branch, divergence from the base branch and
 * uncommitted work. Read-only: every git call runs with `--no-optional-locks`, so `git status`
 * never refreshes (writes) another session's index.
 */
import { execFile } from "node:child_process"
import { realpathSync, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { promisify } from "node:util"

const execFileP = promisify(execFile)

/** Uncommitted work older than this marks a lane's files as orphaned; also the idle bar for merged-clean lanes. */
export const ORPHAN_AGE_MS = 24 * 3_600_000
/** File names kept per lane (JSON) before the rest are only counted. */
export const LANE_FILES_CAP = 20
/** Parallel git processes while reading lanes. */
const CONCURRENCY = 8

/** One record of `git worktree list --porcelain`. */
export interface WorktreeEntry {
  path: string
  /** Full HEAD sha; null for a bare entry. */
  head: string | null
  /** Short branch name (`refs/heads/` stripped); null when detached or bare. */
  branch: string | null
  locked: boolean
  prunable: boolean
}

/** Every worktree record in porcelain order (the main checkout first). */
export function parseWorktreePorcelain(porcelain: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = []
  for (const block of porcelain.split(/\n\s*\n/)) {
    const lines = block.split("\n")
    const head = lines.find((l) => l.startsWith("worktree "))
    if (head === undefined) continue
    const sha = lines.find((l) => l.startsWith("HEAD "))?.slice("HEAD ".length) ?? null
    const ref = lines.find((l) => l.startsWith("branch "))?.slice("branch ".length) ?? null
    out.push({
      path: head.slice("worktree ".length),
      head: sha,
      branch: ref === null ? null : ref.replace(/^refs\/heads\//, ""),
      locked: lines.some((l) => l.startsWith("locked")),
      prunable: lines.some((l) => l.startsWith("prunable")),
    })
  }
  return out
}

/** One path from `git status --porcelain=v1 -z`. */
export interface StatusEntry {
  path: string
  /** Two-letter porcelain code, e.g. ` M`, `A `, `??`. */
  code: string
}

/** Parse `git status --porcelain=v1 -z` (a rename or copy carries its source as the next NUL field, skipped). */
export function parseStatusZ(out: string): StatusEntry[] {
  const fields = out.split("\0")
  const entries: StatusEntry[] = []
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i] ?? ""
    if (f.length < 4) continue
    const code = f.slice(0, 2)
    entries.push({ path: f.slice(3), code })
    if (code.includes("R") || code.includes("C")) i++
  }
  return entries
}

/** A changed path with its mtime (null when deleted; an untracked directory gives the directory's own mtime). */
export interface ChangedFile extends StatusEntry {
  mtimeMs: number | null
}

/** Raw facts about one worktree, as read from git and the filesystem. */
export interface LaneReading extends WorktreeEntry {
  /** The main checkout (first porcelain record). */
  main: boolean
  /** The checkout this command runs in. */
  self: boolean
  /** Commits on HEAD not on the base; null when the base or HEAD is unknown. */
  ahead: number | null
  /** Commits on the base not on HEAD; null when the base or HEAD is unknown. */
  behind: number | null
  lastCommitMs: number | null
  /** Index mtime: moves on checkout, add and commit (a status read with optional locks off never moves it). */
  indexMs: number | null
  changes: readonly ChangedFile[]
}

/** One worktree as reported by `repo lanes`. */
export interface Lane {
  path: string
  branch: string | null
  /** Short HEAD sha. */
  head: string | null
  main: boolean
  self: boolean
  locked: boolean
  prunable: boolean
  ahead: number | null
  behind: number | null
  /** Tracked files with staged or unstaged changes. */
  dirty: number
  untracked: number
  /** First {@link LANE_FILES_CAP} tracked changes as `<code> <path>`. */
  dirtyFiles: string[]
  /** First {@link LANE_FILES_CAP} untracked paths (directories end with `/`). */
  untrackedFiles: string[]
  /** mtime of the oldest changed path still on disk; null when none. */
  oldestChangeMs: number | null
  lastCommitMs: number | null
  /** Newest of the index mtime and every changed file's mtime. */
  lastActiveMs: number | null
  /** Changed paths untouched for {@link ORPHAN_AGE_MS} or more (capped). */
  staleFiles: string[]
  staleCount: number
}

/** Why a lane looks abandoned. Report only: nothing is ever removed. */
export type OrphanKind = "stale-dirty" | "merged-clean" | "prunable"

export interface Orphan {
  kind: OrphanKind
  path: string
  branch: string | null
  detail: string
  /** The cleanup command for whoever owns the lane. Never run by the tool. */
  fix: string
}

const maxOrNull = (xs: readonly (number | null)[]): number | null => {
  const ns = xs.filter((x): x is number => x !== null)
  return ns.length === 0 ? null : Math.max(...ns)
}

/** Turn readings into lanes and orphan flags. Pure: `now` is injected. */
export function assessLanes(readings: readonly LaneReading[], now: number): { lanes: Lane[]; orphans: Orphan[] } {
  const lanes: Lane[] = []
  const orphans: Orphan[] = []
  for (const r of readings) {
    const tracked = r.changes.filter((c) => c.code !== "??")
    const untracked = r.changes.filter((c) => c.code === "??")
    const mtimes = r.changes.map((c) => c.mtimeMs).filter((m): m is number => m !== null)
    const stale = r.changes.filter((c) => c.mtimeMs !== null && now - c.mtimeMs >= ORPHAN_AGE_MS)
    const lastActiveMs = maxOrNull([r.indexMs, ...mtimes])
    const lane: Lane = {
      path: r.path,
      branch: r.branch,
      head: r.head === null ? null : r.head.slice(0, 9),
      main: r.main,
      self: r.self,
      locked: r.locked,
      prunable: r.prunable,
      ahead: r.ahead,
      behind: r.behind,
      dirty: tracked.length,
      untracked: untracked.length,
      dirtyFiles: tracked.slice(0, LANE_FILES_CAP).map((c) => `${c.code.trim()} ${c.path}`),
      untrackedFiles: untracked.slice(0, LANE_FILES_CAP).map((c) => c.path),
      oldestChangeMs: mtimes.length === 0 ? null : Math.min(...mtimes),
      lastCommitMs: r.lastCommitMs,
      lastActiveMs,
      staleFiles: stale.slice(0, LANE_FILES_CAP).map((c) => c.path),
      staleCount: stale.length,
    }
    lanes.push(lane)
    if (r.prunable) {
      orphans.push({ kind: "prunable", path: r.path, branch: r.branch, detail: "directory gone", fix: "git worktree prune" })
      continue
    }
    if (stale.length > 0) {
      const oldest = Math.min(...stale.map((c) => c.mtimeMs ?? now))
      orphans.push({
        kind: "stale-dirty",
        path: r.path,
        branch: r.branch,
        detail: `${stale.length} uncommitted path(s) untouched ${fmtAge(now - oldest)}: ${lane.staleFiles.slice(0, 2).join(", ")}${stale.length > 2 ? ", ..." : ""}`,
        fix: `git -C ${r.path} status   # then commit, hand off or discard with its owner`,
      })
    }
    const clean = r.changes.length === 0
    const idle = lastActiveMs === null || now - lastActiveMs >= ORPHAN_AGE_MS
    if (!r.main && !r.self && clean && r.ahead === 0 && idle) {
      orphans.push({
        kind: "merged-clean",
        path: r.path,
        branch: r.branch,
        detail: `clean, HEAD fully in the base, idle ${lastActiveMs === null ? "?" : fmtAge(now - lastActiveMs)}`,
        fix: `git worktree remove ${r.path}`,
      })
    }
  }
  const rank: Record<OrphanKind, number> = { "stale-dirty": 0, prunable: 1, "merged-clean": 2 }
  orphans.sort((a, b) => rank[a.kind] - rank[b.kind] || a.path.localeCompare(b.path))
  return { lanes, orphans }
}

/** `45 m`, `7 h`, `3 d`. */
export function fmtAge(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000))
  if (m < 60) return `${m} m`
  const h = Math.floor(m / 60)
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} d`
}

/** Run git read-only; null on any failure (a broken worktree must not fail the whole report). */
async function git(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const r = await execFileP("git", ["--no-optional-locks", ...args], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 ** 2 })
    return r.stdout
  } catch {
    return null
  }
}

async function pool<T, R>(items: readonly T[], n: number, f: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const k = next++
      out[k] = await f(items[k] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}

function real(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

const mtime = (p: string): number | null => statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? null

/**
 * Read every worktree of the repo at `root`. `base` is the ref divergence is measured against;
 * `baseKnown` is false when it does not resolve (ahead/behind are then null). Never throws.
 */
export async function readLanes(root: string, base: string): Promise<{ readings: LaneReading[]; baseKnown: boolean }> {
  const list = await git(root, ["worktree", "list", "--porcelain"])
  if (list === null) return { readings: [], baseKnown: false }
  const baseSha = (await git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]))?.trim() || null
  const self = real(root)
  const entries = parseWorktreePorcelain(list)
  const readings = await pool(entries, CONCURRENCY, async (e): Promise<LaneReading> => {
    const isMain = e === entries[0]
    const reading: LaneReading = { ...e, main: isMain, self: real(e.path) === self, ahead: null, behind: null, lastCommitMs: null, indexMs: null, changes: [] }
    if (e.prunable || e.head === null) return reading
    const [status, counts, ct, idx] = await Promise.all([
      git(e.path, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]),
      baseSha === null ? Promise.resolve(null) : git(root, ["rev-list", "--left-right", "--count", `${baseSha}...${e.head}`]),
      git(root, ["show", "-s", "--format=%ct", e.head]),
      git(e.path, ["rev-parse", "--git-path", "index"]),
    ])
    const m = counts === null ? null : /^(\d+)\s+(\d+)/.exec(counts.trim())
    if (m !== null) {
      reading.behind = Number(m[1])
      reading.ahead = Number(m[2])
    }
    const secs = ct === null ? Number.NaN : Number(ct.trim())
    reading.lastCommitMs = Number.isFinite(secs) && secs > 0 ? secs * 1000 : null
    const idxPath = idx?.trim()
    if (idxPath !== undefined && idxPath.length > 0) reading.indexMs = mtime(isAbsolute(idxPath) ? idxPath : join(e.path, idxPath))
    reading.changes = parseStatusZ(status ?? "").map((s) => ({ ...s, mtimeMs: mtime(join(e.path, s.path)) }))
    return reading
  })
  return { readings, baseKnown: baseSha !== null }
}
