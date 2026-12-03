// Usage: bun scripts/check-package-metadata.ts [ROOT]
/**
 * Package metadata gate (2026-12-03).
 *
 * v0.20.0 published react, svelte, vue and ui-core with no license, repository
 * or homepage, a2a with no description, and 20 packages that list LICENSE in
 * `files` with no LICENSE file on disk, so their npm tarballs carried no
 * licence text. Nothing checked the fields npm renders, so each new package
 * could repeat the gap.
 *
 * Rule, for every public (not `private: true`) package under packages/*,
 * apps/cli and apps/cortex:
 *   - description, license, homepage: non-empty strings
 *   - repository: an object with a url and `directory` equal to the package path
 *   - bugs: a non-empty string or an object with a url
 *   - README.md and LICENSE exist in the package directory (npm packs both
 *     whatever `files` says, and packs neither when the file is absent)
 *   - every `files` entry exists on disk, except globs and the build outputs
 *     `dist` and `build`, which a fresh clone does not have
 *   - engines.node has no alternative whose floor is below Node 22.5
 *
 * Output: one `package: field: problem` line per gap, sorted, then a count.
 * Exit: 1 on any gap, or when no package is found (pattern drift).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** One metadata gap: the package path, the field at fault and what is wrong with it. */
export interface MetadataGap {
  readonly pkg: string
  readonly field: string
  readonly problem: string
}

/** Lowest Node version the framework supports, as [major, minor] (AGENTS.md, Runtime Policy). */
export const NODE_FLOOR: readonly [number, number] = [22, 5]

/** `files` entries that are build outputs: absent in a fresh clone, so never required on disk. */
const BUILD_OUTPUTS: ReadonlySet<string> = new Set(["dist", "build"])

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0

/**
 * The `||` alternatives of an `engines.node` range whose floor is below {@link NODE_FLOOR}.
 * A floor is the first version in the alternative; an alternative with only an upper bound,
 * `*` or no version has no floor and counts as below.
 */
export function nodeRangesBelowFloor(range: string): readonly string[] {
  return range
    .split("||")
    .map((alt) => alt.trim())
    .filter((alt) => {
      const m = /^(>=|>|\^|~|=|v)?\s*v?(\d+)(?:\.(\d+))?/.exec(alt)
      if (!m) return true
      const major = Number(m[2])
      const minor = Number(m[3] ?? 0)
      return major < NODE_FLOOR[0] || (major === NODE_FLOOR[0] && minor < NODE_FLOOR[1])
    })
}

/**
 * Metadata gaps of one package. Pure: `exists` answers whether a path relative to the
 * package directory is on disk.
 *
 * @param dir - Repo-relative package path, for example `packages/core`.
 * @param pkg - The parsed package.json.
 * @param exists - Whether a path relative to `dir` exists.
 * @returns The gaps, empty for a private package or a complete one.
 */
export function metadataGaps(dir: string, pkg: unknown, exists: (rel: string) => boolean): readonly MetadataGap[] {
  if (!isRecord(pkg)) return [{ pkg: dir, field: "package.json", problem: "not a JSON object" }]
  if (pkg.private === true) return []
  const gaps: MetadataGap[] = []
  const gap = (field: string, problem: string): void => void gaps.push({ pkg: dir, field, problem })

  for (const field of ["description", "license", "homepage"]) if (!isText(pkg[field])) gap(field, "missing")

  const repo = pkg.repository
  if (repo === undefined) gap("repository", "missing")
  else if (!isRecord(repo)) gap("repository", "must be an object with url and directory")
  else {
    if (!isText(repo.url)) gap("repository.url", "missing")
    if (!isText(repo.directory)) gap("repository.directory", `missing (expected "${dir}")`)
    else if (repo.directory !== dir) gap("repository.directory", `is "${repo.directory}", expected "${dir}"`)
  }

  const bugs = pkg.bugs
  if (!isText(bugs) && !(isRecord(bugs) && isText(bugs.url))) gap("bugs", "missing (string or object with url)")

  const required = new Set(["README.md", "LICENSE"])
  const files = pkg.files
  if (files !== undefined && !Array.isArray(files)) gap("files", "must be an array")
  for (const entry of Array.isArray(files) ? files : []) {
    if (typeof entry !== "string" || /[*?!{[]/.test(entry)) continue
    const rel = entry.replace(/^\.\//, "").replace(/\/+$/, "")
    if (rel.length > 0 && !BUILD_OUTPUTS.has(rel.split("/").at(-1) ?? "")) required.add(rel)
  }
  for (const rel of required) if (!exists(rel)) gap(rel, "file missing on disk")

  const engines = pkg.engines
  if (isRecord(engines) && engines.node !== undefined) {
    if (typeof engines.node !== "string") gap("engines.node", "must be a string")
    else
      for (const alt of nodeRangesBelowFloor(engines.node))
        gap("engines.node", `"${alt}" allows Node below ${NODE_FLOOR.join(".")} (in "${engines.node}")`)
  }
  return gaps
}

/** Repo-relative directories of every publishable package: packages/*, apps/cli, apps/cortex. */
export function packageDirs(root: string): readonly string[] {
  const packagesDir = join(root, "packages")
  const pkgs = existsSync(packagesDir) ? readdirSync(packagesDir).map((d) => `packages/${d}`) : []
  return [...pkgs, "apps/cli", "apps/cortex"].filter((d) => existsSync(join(root, d, "package.json"))).sort()
}

/** Gaps across the repo at `root`, sorted by their rendered line, plus the package count. */
export function repoGaps(root: string): { readonly gaps: readonly MetadataGap[]; readonly packages: number } {
  const dirs = packageDirs(root)
  const gaps = dirs.flatMap((dir) => {
    let pkg: unknown
    try {
      pkg = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"))
    } catch {
      return [{ pkg: dir, field: "package.json", problem: "not valid JSON" }]
    }
    return metadataGaps(dir, pkg, (rel) => existsSync(join(root, dir, rel)))
  })
  return { gaps: [...gaps].sort((a, b) => (formatGap(a) < formatGap(b) ? -1 : formatGap(a) > formatGap(b) ? 1 : 0)), packages: dirs.length }
}

/** One output line: `package: field: problem`. */
export const formatGap = (g: MetadataGap): string => `${g.pkg}: ${g.field}: ${g.problem}`

function main(): number {
  const root = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "..")
  const { gaps, packages } = repoGaps(root)
  if (packages === 0) {
    console.log("check-package-metadata: found no package.json under packages/*, apps/cli or apps/cortex")
    return 1
  }
  if (gaps.length === 0) {
    console.log(`check-package-metadata: ${packages} packages checked, public ones carry full npm metadata`)
    return 0
  }
  for (const g of gaps) console.log(formatGap(g))
  const affected = new Set(gaps.map((g) => g.pkg)).size
  console.log(`check-package-metadata: ${gaps.length} gaps in ${affected} of ${packages} packages`)
  console.log("Fix: add the named field or file in each package (copy the shape from packages/core), then rerun")
  return 1
}

if (import.meta.main) process.exit(main())
