// File: src/bench-checkout.ts — where a bench's code came from, and whether two SHAs ran the same code.
//
// 2026-12-02 adaptive A/B: the arms ran from the main checkout while `dev`
// moved under them, so their results carried two SHAs (21191dc3d, 7039cfac2).
// The harness code was identical between them, yet the parent read it as SHA
// drift. Three facts settle that kind of question, and this module computes
// them:
//   - which commit the RUNNING code is (the checkout holding this file, not
//     the shell's cwd: `bench-worktree.ts` runs code from a pinned worktree);
//   - whether that checkout is the shared main one or a worktree, and which
//     behavior packages had uncommitted edits when a pass started;
//   - for a results file (or an A/B pair of them) whose cells span SHAs, which
//     cells came from which SHA and whether behavior packages differ between
//     those SHAs.
// Every git call is fail-soft: no git, or an unknown SHA, yields a value
// that says so, never a throw. The grouping and wording are pure.
import { execFileSync } from "node:child_process"
import { basename, dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Paths whose code decides what a bench cell does or how it is scored: the
 * packages on the default agent path, the judge, and the bench's own source.
 * A change elsewhere (docs, apps, UI bindings, tests) cannot change a cell.
 */
export const BEHAVIOR_PATHS: readonly string[] = [
  "packages/core",
  "packages/runtime-shim",
  "packages/memory",
  "packages/llm-provider",
  "packages/judgment",
  "packages/prompts",
  "packages/verification",
  "packages/tools",
  "packages/guardrails",
  "packages/reasoning",
  "packages/cost",
  "packages/trace",
  "packages/runtime",
  "packages/judge-server",
  "packages/benchmarks/src",
]

/** `main` = the shared checkout other sessions edit; `worktree` = a linked git worktree. */
export type CheckoutKind = "main" | "worktree"

/** The checkout holding this module (the code a bench started from here runs). */
export const CODE_DIR: string = dirname(fileURLToPath(import.meta.url))

/**
 * `git <args>` in `cwd`; stdout without trailing whitespace, or null on any
 * failure. Leading whitespace is kept: a porcelain status line starts with one.
 */
export function git(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd()
  } catch {
    return null
  }
}

/** HEAD of the checkout holding `dir` (default: the running code's); "unknown" without git. */
export function headSha(dir: string = CODE_DIR): string {
  return git(dir, ["rev-parse", "HEAD"]) ?? "unknown"
}

/**
 * `worktree` when `dir` sits in a linked worktree (its git dir differs from the
 * common git dir), else `main`. Null without git.
 */
export function checkoutKindOf(dir: string = CODE_DIR): CheckoutKind | null {
  const gitDir = git(dir, ["rev-parse", "--path-format=absolute", "--git-dir"])
  const common = git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  if (gitDir === null || common === null) return null
  return resolve(gitDir) === resolve(common) ? "main" : "worktree"
}

/** The main checkout's root (parent of the common git dir); null without git. */
export function mainCheckoutRoot(dir: string = CODE_DIR): string | null {
  const common = git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  return common === null ? null : dirname(resolve(common))
}

/** The behavior path a repo-relative file belongs to; null when it is outside them. */
export function behaviorPackageOf(file: string): string | null {
  return BEHAVIOR_PATHS.find((p) => file === p || file.startsWith(`${p}/`)) ?? null
}

/**
 * Behavior packages named by `git status --porcelain` lines with uncommitted
 * TRACKED edits (untracked `??` files are left out: nothing imports them
 * until a tracked file changes). Pure.
 */
export function dirtyPackagesFromStatus(porcelain: string): string[] {
  const out = new Set<string>()
  for (const line of porcelain.split("\n")) {
    if (line.length < 4 || line.startsWith("??")) continue
    // Rename lines read `R  old -> new`; the new path is what runs.
    const path = line.slice(3).split(" -> ").pop()!.replace(/^"|"$/g, "")
    const pkg = behaviorPackageOf(path)
    if (pkg !== null) out.add(pkg)
  }
  return [...out].sort()
}

/** Behavior packages with uncommitted tracked edits in the checkout holding `dir`; [] without git. */
export function dirtyBehaviorPackages(dir: string = CODE_DIR): string[] {
  const top = git(dir, ["rev-parse", "--show-toplevel"])
  if (top === null) return []
  return dirtyPackagesFromStatus(git(top, ["status", "--porcelain", "--", ...BEHAVIOR_PATHS]) ?? "")
}

/**
 * Behavior packages that differ between commits `a` and `b`
 * (`git diff --name-only a b -- <behavior paths>`): [] = the same code ran;
 * null = git could not compare them (unknown SHA, no git).
 */
export function behaviorDiff(a: string, b: string, dir: string = CODE_DIR): string[] | null {
  if (a === b) return []
  // BEHAVIOR_PATHS are repo-relative: run from the toplevel, because from a
  // subdirectory (CODE_DIR is packages/benchmarks/src) git resolves them
  // against that subdirectory, matches nothing, and every pair reads "identical".
  const top = git(dir, ["rev-parse", "--show-toplevel"])
  if (top === null) return null
  const out = git(top, ["diff", "--name-only", a, b, "--", ...BEHAVIOR_PATHS])
  if (out === null) return null
  return [...new Set(out.split("\n").filter((l) => l.length > 0).map((f) => behaviorPackageOf(f) ?? f))].sort()
}

/** One-line description of whether two SHAs ran the same behavior code. Pure. */
export function describeBehaviorDiff(a: string, b: string, diff: readonly string[] | null): string {
  const pair = `${a.slice(0, 9)}..${b.slice(0, 9)}`
  if (diff === null) return `behavior packages ${pair}: UNKNOWN (git could not compare these SHAs)`
  if (diff.length === 0) return `behavior packages ${pair}: identical (same harness code; the SHA difference is not harness drift)`
  return `behavior packages ${pair}: DIFFER in ${diff.join(", ")} (cells from these SHAs ran different code)`
}

// ── mixed-SHA results ─────────────────────────────────────────────────────────

/** The parts of a results file the mixed-SHA report reads. */
export interface ShaSource {
  readonly file: string
  readonly gitSha: string
  readonly cells: ReadonlyArray<{ readonly cellId: string; readonly gitSha?: string }>
}

/** Cells of one SHA. `assumed`: cells recorded before per-pass SHAs, attributed to the file's start SHA. */
export interface ShaGroup {
  readonly sha: string
  readonly cells: readonly string[]
  readonly files: readonly string[]
  readonly assumed: boolean
}

/** Cells grouped by the SHA that produced them, in first-seen order. Pure. */
export function groupCellsBySha(sources: readonly ShaSource[]): ShaGroup[] {
  const groups = new Map<string, { cells: string[]; files: Set<string>; assumed: boolean }>()
  for (const s of sources) {
    for (const c of s.cells) {
      const sha = c.gitSha ?? s.gitSha
      const g = groups.get(sha) ?? { cells: [], files: new Set<string>(), assumed: false }
      g.cells.push(c.cellId)
      g.files.add(basename(s.file))
      if (c.gitSha === undefined) g.assumed = true
      groups.set(sha, g)
    }
  }
  return [...groups].map(([sha, g]) => ({ sha, cells: g.cells, files: [...g.files], assumed: g.assumed }))
}

const MAX_NAMED_CELLS = 30

/**
 * Null when every cell read came from one SHA. Otherwise lines naming which
 * cells came from which SHA and whether behavior packages differ between each
 * later SHA and the first. It neither accepts nor rejects the comparison: the
 * reader decides with the facts in front of it.
 */
export function mixedShaReport(
  sources: readonly ShaSource[],
  diff: (a: string, b: string) => readonly string[] | null = (a, b) => behaviorDiff(a, b),
): string[] | null {
  const groups = groupCellsBySha(sources)
  if (groups.length < 2) return null
  const lines = [`MIXED SHA: the cells in these results files come from ${groups.length} commits (reported, not accepted or rejected).`]
  for (const g of groups) {
    const named = g.cells.slice(0, MAX_NAMED_CELLS).join(", ")
    const more = g.cells.length > MAX_NAMED_CELLS ? `, +${g.cells.length - MAX_NAMED_CELLS} more` : ""
    const note = g.assumed ? " (some cells predate per-pass SHAs; attributed to the file's start SHA)" : ""
    lines.push(`  ${g.sha.slice(0, 9)}: ${g.cells.length} cell(s) in ${g.files.join(", ")}${note}: ${named}${more}`)
  }
  const first = groups[0]!.sha
  for (const g of groups.slice(1)) lines.push(`  ${describeBehaviorDiff(first, g.sha, diff(first, g.sha))}`)
  return lines
}

/**
 * Print the mixed-SHA report for the results files a reader (verdict, gate)
 * reads, each line prefixed with `tag`, to stderr. Says nothing for one SHA.
 * `read` loads a results file (the reader's own loader).
 */
export function warnMixedSha(files: readonly string[], tag: string, read: (file: string) => Omit<ShaSource, "file">): void {
  const lines = mixedShaReport(files.filter((f) => f.length > 0).map((f) => ({ file: f, ...read(f) })))
  if (lines) console.error(lines.map((l) => `[${tag}] ${l}`).join("\n"))
}
