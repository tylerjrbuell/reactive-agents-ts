// File: src/h3/results-paths.ts — how an H3 results file stores the paths of a cell.
//
// A results file is committed to the wiki, so it must not embed the machine's
// absolute paths (a home directory is personal data; H3 v0.20 HEAD report,
// 2026-12-02). On disk, `traceFile`, `traceDir` and `workDir` are relative to
// the repo root that holds the results file (the nearest ancestor with a
// `.git` entry; the file's own directory when there is none). In memory they
// are absolute: `readH3Results` resolves them, `storedCell` relativizes them.
// A path outside that root stays absolute (it is not repo-relative, and a
// `../..` chain out of the repo would only hide where it points). Files
// recorded before this change hold absolute paths and are read unchanged.
import { existsSync, readFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { H3Cell, H3Results } from "./run-h3.js"

/**
 * The root a results file's cell paths are relative to.
 *
 * @param resultsFile Path of the results file (need not exist yet).
 * @returns The nearest ancestor directory holding a `.git` entry, else the file's directory.
 */
export function resultsRootOf(resultsFile: string): string {
  const start = dirname(resolve(resultsFile))
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir
    if (dirname(dir) === dir) return start
  }
}

/** `abs` relative to `root` (forward slashes), or `abs` unchanged when it lies outside `root`. */
export function toStoredPath(abs: string, root: string): string {
  if (!isAbsolute(abs)) return abs
  const rel = relative(root, abs)
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return abs
  return rel.split(sep).join("/")
}

/** A stored path resolved against `root`; absolute paths pass through. */
export const fromStoredPath = (p: string, root: string): string => (isAbsolute(p) ? p : resolve(root, p))

/** Map the three path fields; a field a hand-written or partial file lacks stays as it is. */
const mapPaths = (c: H3Cell, f: (p: string) => string): H3Cell => ({
  ...c,
  ...(typeof c.traceFile === "string" ? { traceFile: f(c.traceFile) } : {}),
  ...(typeof c.traceDir === "string" ? { traceDir: f(c.traceDir) } : {}),
  ...(typeof c.workDir === "string" ? { workDir: f(c.workDir) } : {}),
})

/** A cell as written to disk: its paths relative to `root` (see the file header). */
export const storedCell = (c: H3Cell, root: string): H3Cell => mapPaths(c, (p) => toStoredPath(p, root))

/** A cell as read from disk: its paths absolute again. */
export const loadedCell = (c: H3Cell, root: string): H3Cell => mapPaths(c, (p) => fromStoredPath(p, root))

/**
 * Read an H3 results file with every cell path absolute, whatever directory
 * the reader runs from.
 *
 * @param file Path of a results file written by `run-h3.ts`.
 * @returns The parsed results, cell paths resolved against {@link resultsRootOf}.
 */
export function readH3Results(file: string): H3Results {
  const r = JSON.parse(readFileSync(file, "utf8")) as H3Results
  const root = resultsRootOf(file)
  return { ...r, cells: r.cells.map((c) => loadedCell(c, root)) }
}
