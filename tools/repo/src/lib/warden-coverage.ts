import { matchesGlob } from "./glob.ts"
import { scopeFiles, type OwnershipEntry } from "./ownership.ts"

/**
 * Warden coverage: a PR that changes files a warden owns must say, in its body, which warden covered
 * them. `.wardens/` is gitignored and per machine, so CI can only read evidence the PR carries.
 *
 * Pure functions only. The `warden-coverage` builtin in `builtins.ts` owns env and git access.
 * Format and local-run recipe: tools/repo/README.md ("Warden coverage").
 */

/** One data row of the `## Warden coverage` table. */
export interface CoverageRow {
  path: string
  warden: string
  report: string
}

/** What the PR body's `## Warden coverage` section says. */
export interface ParsedCoverage {
  /** A `Warden coverage` heading exists. */
  present: boolean
  rows: readonly CoverageRow[]
  /** Paths listed under `Unwarded edits` (empty for `none`). */
  unwarded: readonly string[]
  /** Table lines that do not parse, each with the reason. */
  malformed: readonly string[]
}

/** Result of {@link checkWardenCoverage}. */
export interface CoverageResult {
  ok: boolean
  output: string
  /** One line telling the author how to fix the PR body. */
  next?: string
}

const PLACEHOLDER = /^(?:tbd|todo|-+|\?+|n\/a|<.*>)$/i
const SEPARATOR_CELL = /^:?-+:?$/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/
const UNWARDED_LABEL = /^\s*(?:\*\*|__)?\s*unwarded edits\s*:?\s*(?:\*\*|__)?\s*:?\s*(.*)$/i
const NONE_ITEM = /^(?:none|n\/a|-+)?$/i
/** Max files named in the failure output; the rest are counted. */
const FILE_CAP = 25
const ROW_HINT = "<UpwardReport status or id>"

const unquote = (s: string): string => s.trim().replace(/^`+|`+$/g, "").trim()

/** Drop HTML comments; an unterminated one hides the rest of the body, as GitHub renders it. */
function stripComments(body: string): string {
  return body.replace(/<!--[\s\S]*?-->/g, "").replace(/<!--[\s\S]*$/, "")
}

/** Cells of a `| a | b | c |` line. */
function cells(line: string): string[] {
  let t = line.trim().replace(/^\|/, "")
  t = t.replace(/\|$/, "")
  return t.split("|").map((c) => c.trim())
}

/** Path of an `Unwarded edits` item: `- path (reason)`, `- \`path\`: reason`; undefined for `none` and empty. */
function unwardedItem(raw: string): string | undefined {
  const text = raw.replace(/^\s*(?:[-*+]\s+)?/, "").replace(/`/g, "").trim()
  if (NONE_ITEM.test(text)) return undefined
  const token = text.split(/[\s(]/)[0]?.replace(/[:,;]+$/, "") ?? ""
  return NONE_ITEM.test(token) ? undefined : token
}

/** Parse the `Warden coverage` section of a PR body. */
export function parseWardenCoverage(prBody: string): ParsedCoverage {
  const lines = stripComments(prBody).replace(/\r/g, "").split("\n")
  const rows: CoverageRow[] = []
  const unwarded: string[] = []
  const malformed: string[] = []
  let level = 0
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    const h = HEADING.exec(lines[i] as string)
    if (h !== null && /^warden coverage\b/i.test(h[2] as string)) {
      level = (h[1] as string).length
      start = i + 1
      break
    }
  }
  if (start < 0) return { present: false, rows, unwarded, malformed }

  let mode: "table" | "unwarded" | "other" = "table"
  let tableLine = 0
  let fenced = false
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] as string
    if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced
    if (fenced) continue
    const h = HEADING.exec(line)
    if (h !== null) {
      if (/^unwarded edits\b/i.test(h[2] as string)) {
        mode = "unwarded"
        continue
      }
      if ((h[1] as string).length <= level) break
      mode = "other"
      continue
    }
    if (line.trim().startsWith("|")) {
      if (mode !== "table") continue
      const c = cells(line)
      const n = tableLine++
      if (n === 0) {
        if (c.length !== 3) malformed.push(`${line.trim()}: header must have exactly 3 cells (path | warden | report), has ${c.length}`)
      } else if (n === 1) {
        if (c.length !== 3 || !c.every((x) => SEPARATOR_CELL.test(x)))
          malformed.push(`${line.trim()}: second table line must be the separator (|---|---|---|)`)
      } else if (c.length !== 3) {
        malformed.push(`${line.trim()}: row must have exactly 3 cells (path | warden | report), has ${c.length}`)
      } else if (c.some((x) => x.length === 0)) {
        malformed.push(`${line.trim()}: row has an empty cell`)
      } else if (PLACEHOLDER.test(unquote(c[2] as string))) {
        malformed.push(`${line.trim()}: report cell is a placeholder; name the UpwardReport status or id`)
      } else {
        rows.push({ path: unquote(c[0] as string), warden: unquote(c[1] as string), report: unquote(c[2] as string) })
      }
      continue
    }
    if (line.trim().length === 0) continue
    const label = UNWARDED_LABEL.exec(line)
    if (label !== null) {
      mode = "unwarded"
      const inline = unwardedItem(label[1] as string)
      if (inline !== undefined) unwarded.push(inline)
      continue
    }
    if (mode === "unwarded") {
      const item = unwardedItem(line)
      if (item !== undefined) unwarded.push(item)
    }
  }
  return { present: true, rows, unwarded, malformed }
}

/** True when a row or unwarded path names `file`: equal, a directory prefix (`dir/` or `dir`), or a glob. */
export function pathCovers(rowPath: string, file: string): boolean {
  const p = rowPath.replace(/^\.\//, "")
  if (p.length === 0) return false
  if (p === file) return true
  const dir = p.replace(/\/+$/, "")
  if (dir.length > 0 && file.startsWith(`${dir}/`)) return true
  return /[*?]/.test(p) && matchesGlob(file, p)
}

interface FileProblem {
  file: string
  owners: readonly string[]
  reason: string
}

/** Row path to paste for `file`: its directory with a trailing slash, or the file itself at the repo root. */
const dirOf = (file: string): string => {
  const i = file.lastIndexOf("/")
  return i < 0 ? file : file.slice(0, i + 1)
}

/**
 * Decide whether the PR body evidences warden coverage for every owned changed file. A file is owned
 * when an ownership row with a non-null owner matches it; unowned and null-owner files never fail.
 * Fails when the table is missing or malformed, an owned file has no row naming one of its owners, or
 * an owned file is listed under `Unwarded edits` (the warden did not run, so the PR needs fixing).
 */
export function checkWardenCoverage(input: {
  changed: readonly string[]
  body: string
  entries: readonly OwnershipEntry[]
}): CoverageResult {
  const files = [...new Set(input.changed)].sort()
  const owned = files.flatMap((file) => {
    const owners = scopeFiles([file], input.entries).owners
    return owners.length > 0 ? [{ file, owners }] : []
  })
  if (owned.length === 0)
    return { ok: true, output: `warden-coverage: ${files.length} changed files, none owned by a warden; no coverage table needed` }

  const parsed = parseWardenCoverage(input.body)
  const problems: FileProblem[] = []
  for (const { file, owners } of owned) {
    if (parsed.unwarded.some((u) => pathCovers(u, file))) {
      problems.push({ file, owners, reason: 'listed under "Unwarded edits" (the warden did not run: dispatch it, then replace the line with a table row)' })
      continue
    }
    if (!parsed.present) {
      problems.push({ file, owners, reason: 'no "## Warden coverage" section in the PR body' })
      continue
    }
    const covering = parsed.rows.filter((r) => pathCovers(r.path, file))
    if (covering.length === 0) problems.push({ file, owners, reason: "no row covers this file" })
    else if (!covering.some((r) => owners.includes(r.warden)))
      problems.push({ file, owners, reason: `row names ${[...new Set(covering.map((r) => r.warden))].join(", ")}; owner is ${owners.join(" or ")}` })
  }

  if (problems.length === 0 && parsed.malformed.length === 0)
    return { ok: true, output: `warden-coverage: ${owned.length} owned changed files, each covered by a PR-body row from its owner` }

  const out: string[] = [
    problems.length > 0
      ? `warden-coverage: ${problems.length} of ${owned.length} owned changed files lack warden evidence in the PR body`
      : `warden-coverage: the "## Warden coverage" table in the PR body is malformed (${owned.length} owned changed files)`,
    ...problems.slice(0, FILE_CAP).map((p) => `  ${p.file} [${p.owners.join(" | ")}]: ${p.reason}`),
  ]
  if (problems.length > FILE_CAP) out.push(`  (+${problems.length - FILE_CAP} more)`)
  for (const m of parsed.malformed.slice(0, FILE_CAP)) out.push(`  malformed table line: ${m}`)

  // One row per (directory, warden), grouped by warden: a dir row covers its children for that warden.
  const paste = [
    ...new Set(
      problems
        .filter((p) => !p.reason.startsWith("listed under"))
        .map((p) => `${p.owners[0] as string}\t${dirOf(p.file)}`),
    ),
  ]
    .sort()
    .map((k) => {
      const [warden, path] = k.split("\t") as [string, string]
      return `| ${path} | ${warden} | ${ROW_HINT} |`
    })
  if (paste.length > 0) {
    out.push("rows to paste into the table:")
    out.push(...paste.slice(0, FILE_CAP))
    if (paste.length > FILE_CAP) out.push(`(+${paste.length - FILE_CAP} more)`)
  }

  const fixes: string[] = []
  if (parsed.malformed.length > 0) fixes.push("fix the malformed table lines above (3 cells each, a real report)")
  if (problems.some((p) => p.reason.startsWith("listed under"))) fixes.push('dispatch the warden for files under "Unwarded edits", then delete the line')
  if (paste.length > 0)
    fixes.push(
      `add a row "| <path> | <warden> | <UpwardReport status or id> |" per file/dir above to the "## Warden coverage" table in the PR body (dispatch the warden first if it did not run)`,
    )
  return { ok: false, output: out.join("\n"), next: `${fixes.join("; ")}; edit the PR body, CI re-runs on edit` }
}
