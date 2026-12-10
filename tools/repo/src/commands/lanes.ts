import { homedir } from "node:os"
import { relative } from "node:path"
import type { Command } from "../cli.ts"
import { flagValue, rejectUnknown } from "../lib/args.ts"
import { assessLanes, fmtAge, type Lane, ORPHAN_AGE_MS, type Orphan, readLanes } from "../lib/lanes.ts"
import { resolveRoot } from "../lib/root.ts"

/** Changed file names shown per lane in the text view. */
const NAMES_SHOWN = 5

/** Everything `repo lanes --json` prints. */
export interface LanesReport {
  base: string
  /** False when `base` does not resolve; ahead/behind are then null. */
  baseKnown: boolean
  generatedAt: string
  elapsedMs: number
  lanes: Lane[]
  orphans: Orphan[]
}

/** Path under the main checkout as repo-relative, under home as `~/...`, else absolute. */
function shortPath(p: string, mainPath: string): string {
  if (p === mainPath) return "."
  const rel = relative(mainPath, p)
  if (!rel.startsWith("..") && !rel.startsWith("/")) return rel
  const home = homedir()
  return p.startsWith(`${home}/`) ? `~/${p.slice(home.length + 1)}` : p
}

function where(l: Lane): string {
  return l.branch ?? `@${l.head ?? "?"}`
}

/** Live: the main checkout, this checkout, or any lane active within {@link ORPHAN_AGE_MS}. */
function isLive(l: Lane, now: number): boolean {
  return l.main || l.self || (l.lastActiveMs !== null && now - l.lastActiveMs < ORPHAN_AGE_MS)
}

/** Main checkout first, then by last activity (newest first). */
function laneOrder(a: Lane, b: Lane): number {
  return Number(b.main) - Number(a.main) || (b.lastActiveMs ?? 0) - (a.lastActiveMs ?? 0) || a.path.localeCompare(b.path)
}

function laneLines(l: Lane, mainPath: string, now: number): string[] {
  const div = l.ahead === null || l.behind === null ? "+?/-?" : `+${l.ahead}/-${l.behind}`
  const tags = [l.main ? "main" : "", l.self ? "self" : "", l.locked ? "locked" : "", l.prunable ? "prunable" : ""].filter((t) => t.length > 0)
  const changes = l.dirty + l.untracked === 0 ? "clean" : `${l.dirty} dirty, ${l.untracked} untracked`
  const oldest = l.oldestChangeMs === null ? "" : ` | oldest change ${fmtAge(now - l.oldestChangeMs)}`
  const commit = l.lastCommitMs === null ? "" : ` | commit ${fmtAge(now - l.lastCommitMs)} ago`
  const out = [`  ${shortPath(l.path, mainPath)} [${where(l)}]${tags.length > 0 ? ` (${tags.join(", ")})` : ""} ${div} | ${changes}${oldest}${commit}`]
  const names = [...l.dirtyFiles, ...l.untrackedFiles.map((p) => `?? ${p}`)]
  if (names.length > 0) {
    const more = l.dirty + l.untracked - Math.min(names.length, NAMES_SHOWN)
    out.push(`      ${names.slice(0, NAMES_SHOWN).join(", ")}${more > 0 ? ` (+${more} more)` : ""}`)
  }
  return out
}

/**
 * Text view. `head` (uncapped): summary and the main checkout. `body` (capped): live lanes with their
 * files, then orphans, then idle unflagged lanes, so the cap drops the least useful lines. The caller adds `next:`.
 */
export function renderLanes(r: LanesReport, now: number): { head: string[]; body: string[] } {
  const mainPath = r.lanes.find((l) => l.main)?.path ?? ""
  const sorted = [...r.lanes].sort(laneOrder)
  const live = sorted.filter((l) => isLive(l, now))
  const flagged = new Set(r.orphans.map((o) => o.path))
  const idle = sorted.filter((l) => !isLive(l, now) && !flagged.has(l.path))
  const busy = r.lanes.filter((l) => l.dirty + l.untracked > 0).length
  const head = [
    `lanes: ${r.lanes.length} worktrees vs ${r.base}${r.baseKnown ? "" : " (base not found: ahead/behind n/a)"}; ${live.length} live (active < ${fmtAge(ORPHAN_AGE_MS)}), ${busy} with uncommitted work, ${r.orphans.length} orphan flags (report only) [${r.elapsedMs} ms]`,
  ]
  const main = r.lanes.find((l) => l.main)
  if (main !== undefined) {
    head.push(`main checkout ${main.path} on ${where(main)}: ${main.dirty} dirty, ${main.untracked} untracked${main.self ? "" : "; another session may own it, so edit in your own worktree"}`)
  }
  const body: string[] = ["live (path [branch] ahead/behind base | changes | oldest change | last commit):"]
  for (const l of live) body.push(...laneLines(l, mainPath, now))
  if (r.orphans.length > 0) {
    body.push(`orphans (ask the owning session first; --json gives each cleanup command):`)
    for (const o of r.orphans) body.push(`  ${o.kind.padEnd(12)} ${shortPath(o.path, mainPath)} [${o.branch ?? "detached"}]: ${o.detail}`)
  }
  if (idle.length > 0) {
    body.push(`idle, unflagged (${idle.length}):`)
    for (const l of idle) body.push(...laneLines(l, mainPath, now))
  }
  return { head, body }
}

/** `repo lanes`: who holds which worktree, what is uncommitted where, and which lanes look abandoned. */
export const lanesCommand: Command = {
  name: "lanes",
  summary: "Every worktree: branch, ahead/behind dev, uncommitted files, orphans (read-only)",
  example: "bun run repo lanes",
  detail: [
    "one row per `git worktree list` entry: branch or detached sha, commits ahead/behind the base (default dev), dirty and untracked counts with names, age of the oldest uncommitted change, last commit time",
    "orphan flags (report only, nothing is removed): stale-dirty = uncommitted paths untouched 24 h or more; merged-clean = HEAD fully in the base, clean and idle 24 h (never the main checkout or this one); prunable = directory gone",
    "read-only: git runs with --no-optional-locks, so it never rewrites another session's index",
    "--base <ref>: measure divergence against another ref; --json: full report (file names capped at 20 per lane); --full: lift the 40-line cap",
    "check it before editing the main checkout: another session may own its branch and uncommitted files",
  ],
  async run(args, io) {
    const bad = rejectUnknown(io, "lanes", args, { values: ["--root", "--base"] })
    if (bad !== undefined) return bad
    const root = resolveRoot(flagValue(args, "--root"))
    const base = flagValue(args, "--base") ?? "dev"
    const started = performance.now()
    const { readings, baseKnown } = await readLanes(root, base)
    if (readings.length === 0) return io.fail(`no worktrees read at ${root} (not a git checkout?)`, "bun run repo lanes --root <repo>")
    const now = Date.now()
    const { lanes, orphans } = assessLanes(readings, now)
    const report: LanesReport = { base, baseKnown, generatedAt: new Date(now).toISOString(), elapsedMs: Math.round(performance.now() - started), lanes, orphans }
    io.data(report)
    const { head, body } = renderLanes(report, now)
    for (const l of head) io.result(l)
    for (const l of body) io.out(l)
    io.result("next: edit only in your own worktree; bun run repo lanes --full lists every lane")
    return 0
  },
}
