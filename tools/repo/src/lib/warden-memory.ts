/**
 * Warden memory: plain committed files, one directory per warden, read by any harness through
 * `bun run warden memory load <warden>` (pilot: wiki/Research/Pilots/2026-12-16-warden-memory-pilot/README.md).
 *
 * Store: `.claude/wardens/memory/<warden>/MEMORY.md`, plus optional topic notes (`*.md`) in the same dir.
 * Write path: a warden proposes lessons under `memory-proposals:` in its UpwardReport; the parent merges
 * accepted ones with `warden memory promote`, and they land through PR review. No warden edits its own memory.
 *
 * The caps are constants here, not keys in `.claude/wardens.yaml`: the wardens CLI's `doctor --strict`
 * fails on unknown config keys.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parse } from "yaml"
import { yamlBlock } from "./brief-constraints.ts"

/** Max lines in one MEMORY.md (load prints at most this; promote and the gate refuse more). */
export const MEMORY_MAX_LINES = 100
/** Max UTF-8 bytes in one MEMORY.md. */
export const MEMORY_MAX_BYTES = 8192
/** Max entries in one report's `memory-proposals`. */
export const PROPOSAL_MAX_COUNT = 3
/** Max characters in one proposal. */
export const PROPOSAL_MAX_CHARS = 240
/** Repo-relative store directory. */
export const MEMORY_DIR = ".claude/wardens/memory"
/** The section `promote` appends lessons to. */
export const LESSONS_HEADING = "## Lessons"

/**
 * Secret-key regex, character for character the `secret_patterns` value in `.githooks/pre-commit` (pinned by
 * tools/repo/tests/warden-memory.test.ts, so the two cannot drift). The same ERE source is valid JS regex.
 */
export const SECRET_PATTERN_SOURCE =
  "sk-ant-api[0-9]{2}-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|xox[baprs]-[A-Za-z0-9-]{10,}"
const SECRET_RE = new RegExp(SECRET_PATTERN_SOURCE)

/** A warden name that is safe as one path segment. Declaration in wardens.yaml is checked on top of this. */
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/

/** Does `text` contain something shaped like an API key or token? */
export function hasSecret(text: string): boolean {
  return SECRET_RE.test(text)
}

/** Warden names declared under `wardens:` in `.claude/wardens.yaml`, sorted; none when the file is absent or unreadable. */
export function declaredWardens(root: string): readonly string[] {
  const file = join(root, ".claude", "wardens.yaml")
  if (!existsSync(file)) return []
  let doc: unknown
  try {
    doc = parse(readFileSync(file, "utf8"))
  } catch {
    return []
  }
  const w = typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>).wardens : undefined
  return typeof w === "object" && w !== null && !Array.isArray(w) ? Object.keys(w).sort() : []
}

/** Is `warden` a declared warden with a path-safe name? */
function isDeclared(root: string, warden: string): boolean {
  return NAME_RE.test(warden) && declaredWardens(root).includes(warden)
}

/** Repo-relative path of a warden's MEMORY.md. */
export function memoryRelPath(warden: string): string {
  return `${MEMORY_DIR}/${warden}/MEMORY.md`
}

/** Line count (a trailing newline does not add a line) and UTF-8 byte size. */
export function measure(text: string): { lines: number; bytes: number } {
  return { lines: text.length === 0 ? 0 : text.replace(/\n$/, "").split("\n").length, bytes: Buffer.byteLength(text, "utf8") }
}

/** Why `text` breaks the MEMORY.md cap, or null when it fits. */
export function capProblem(text: string): string | null {
  const m = measure(text)
  if (m.lines <= MEMORY_MAX_LINES && m.bytes <= MEMORY_MAX_BYTES) return null
  return `${m.lines} lines / ${m.bytes} bytes exceeds the cap of ${MEMORY_MAX_LINES} lines / ${MEMORY_MAX_BYTES} bytes`
}

/** The longest whole-line prefix of `text` within the cap, and how many lines were left out. */
export function capText(text: string): { text: string; truncated: boolean; omittedLines: number } {
  if (capProblem(text) === null) return { text, truncated: false, omittedLines: 0 }
  const lines = text.replace(/\n$/, "").split("\n")
  const kept: string[] = []
  let bytes = 0
  for (const l of lines) {
    const size = Buffer.byteLength(l, "utf8") + 1
    if (kept.length >= MEMORY_MAX_LINES || bytes + size > MEMORY_MAX_BYTES) break
    kept.push(l)
    bytes += size
  }
  return { text: kept.length === 0 ? "" : `${kept.join("\n")}\n`, truncated: true, omittedLines: lines.length - kept.length }
}

/** Result of loading one warden's memory. */
export type LoadResult =
  | { kind: "unknown"; warden: string; declared: readonly string[] }
  | { kind: "empty"; warden: string; path: string }
  | { kind: "memory"; warden: string; path: string; text: string; truncated: boolean; omittedLines: number; topics: readonly string[] }

/** Load `warden`'s MEMORY.md, capped, plus the names of its topic notes. Unknown or unsafe names never touch the disk. */
export function loadMemory(root: string, warden: string): LoadResult {
  if (!isDeclared(root, warden)) return { kind: "unknown", warden, declared: declaredWardens(root) }
  const path = memoryRelPath(warden)
  const file = join(root, path)
  if (!existsSync(file)) return { kind: "empty", warden, path }
  const capped = capText(readFileSync(file, "utf8"))
  const topics = readdirSync(join(root, MEMORY_DIR, warden))
    .filter((n) => n.endsWith(".md") && n !== "MEMORY.md")
    .sort()
  return { kind: "memory", warden, path, text: capped.text, truncated: capped.truncated, omittedLines: capped.omittedLines, topics }
}

/** Outcome of validating `memory-proposals`: the cleaned list, or every problem found. */
export type ProposalCheck = { ok: true; proposals: readonly string[] } | { ok: false; errors: readonly string[] }

/**
 * Validate an UpwardReport's `memory-proposals` value. Absent or null is fine (nothing to promote). Otherwise:
 * a list of at most {@link PROPOSAL_MAX_COUNT} non-empty, single-line strings of at most
 * {@link PROPOSAL_MAX_CHARS} characters with no secret match. A lone `none` entry counts as empty, as for the
 * report's other lists. Errors never echo a matched secret.
 */
export function validateProposals(value: unknown): ProposalCheck {
  if (value === undefined || value === null) return { ok: true, proposals: [] }
  if (!Array.isArray(value)) return { ok: false, errors: ["memory-proposals must be a list of strings"] }
  if (value.length > PROPOSAL_MAX_COUNT)
    return { ok: false, errors: [`memory-proposals holds ${value.length} entries; at most ${PROPOSAL_MAX_COUNT} allowed`] }
  const errors: string[] = []
  const proposals: string[] = []
  value.forEach((v: unknown, i) => {
    const at = `memory-proposals[${i + 1}]`
    if (typeof v !== "string") return void errors.push(`${at} must be a string (got ${Array.isArray(v) ? "list" : typeof v})`)
    const t = v.trim()
    if (t.length === 0) return void errors.push(`${at} is empty`)
    if (/[\r\n]/.test(t)) return void errors.push(`${at} must be a single line`)
    if (t.length > PROPOSAL_MAX_CHARS) return void errors.push(`${at} has ${t.length} characters; at most ${PROPOSAL_MAX_CHARS} allowed`)
    if (hasSecret(t)) return void errors.push(`${at} matches a secret pattern (.githooks/pre-commit secret_patterns); remove the key`)
    if (t.toLowerCase() !== "none") proposals.push(t)
  })
  return errors.length > 0 ? { ok: false, errors } : { ok: true, proposals }
}

/** The validated `memory-proposals` of the last `upward-report:` block in `text`. */
export function reportProposals(text: string): ProposalCheck {
  const block = yamlBlock(text, "upward-report")
  if (block === null) return { ok: false, errors: ["no `upward-report:` block found"] }
  let doc: unknown
  try {
    doc = parse(block)
  } catch (e) {
    return { ok: false, errors: [`upward-report block is not valid YAML: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`] }
  }
  const r = typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>)["upward-report"] : undefined
  if (typeof r !== "object" || r === null || Array.isArray(r)) return { ok: false, errors: ["`upward-report:` must be a mapping"] }
  return validateProposals((r as Record<string, unknown>)["memory-proposals"])
}

/** Outcome of merging lessons into a MEMORY.md text. */
export type MergeResult =
  | { ok: true; text: string; added: readonly string[]; skipped: readonly string[] }
  | { ok: false; error: string }

/**
 * Pure merge: append each lesson as `- <text>` at the end of the {@link LESSONS_HEADING} section (creating the file
 * text and the heading when absent), skipping lessons already present and repeats in the batch. Fails, rather than
 * truncate, when the result would break the cap.
 */
export function mergeLessons(existing: string | null, lessons: readonly string[], warden: string): MergeResult {
  const base = existing ?? `# ${warden} memory\n`
  const lines = base.replace(/\n+$/, "").split("\n")
  const present = new Set(lines.map((l) => l.trim()))
  const added: string[] = []
  const skipped: string[] = []
  for (const l of lessons) {
    if (present.has(`- ${l}`)) skipped.push(l)
    else {
      present.add(`- ${l}`)
      added.push(l)
    }
  }
  if (added.length === 0) return { ok: true, text: existing ?? "", added, skipped }
  const bullets = added.map((l) => `- ${l}`)
  const head = lines.findIndex((l) => l.trim() === LESSONS_HEADING)
  let out: string[]
  if (head < 0) out = [...lines, "", LESSONS_HEADING, "", ...bullets]
  else {
    let end = lines.findIndex((l, i) => i > head && /^#{1,2} /.test(l))
    if (end < 0) end = lines.length
    let at = end
    while (at > head + 1 && (lines[at - 1] as string).trim().length === 0) at--
    const gap = at === head + 1 ? [""] : []
    out = [...lines.slice(0, at), ...gap, ...bullets, ...lines.slice(at)]
  }
  const text = `${out.join("\n")}\n`
  const over = capProblem(text)
  if (over !== null)
    return { ok: false, error: `promoting ${added.length} lesson(s) would make MEMORY.md ${over}; prune or merge old lessons first (nothing written)` }
  return { ok: true, text, added, skipped }
}

/**
 * Merge `lessons` into `warden`'s MEMORY.md and write it. Writes nothing when the warden is not declared, a lesson is
 * invalid, or the result would break the cap.
 */
export function promoteMemory(root: string, warden: string, lessons: readonly string[]): MergeResult {
  if (!isDeclared(root, warden)) return { ok: false, error: `unknown warden "${warden}": not a key under wardens: in .claude/wardens.yaml` }
  const v = validateProposals(lessons)
  if (!v.ok) return { ok: false, error: v.errors.join("; ") }
  const file = join(root, memoryRelPath(warden))
  const r = mergeLessons(existsSync(file) ? readFileSync(file, "utf8") : null, v.proposals, warden)
  if (!r.ok || r.added.length === 0) return r
  mkdirSync(join(root, MEMORY_DIR, warden), { recursive: true })
  writeFileSync(file, r.text)
  return r
}

/** One problem the `warden-memory` gate reports. `path` is repo-relative (with `:<line>` for a secret hit). */
export interface StoreProblem {
  path: string
  message: string
}

/**
 * Problems in the store: a directory that names no declared warden, a MEMORY.md over the cap, a symlink, or any
 * file line matching the secret regex. Empty when the store is absent or clean. Never echoes a matched secret.
 */
export function storeProblems(root: string): readonly StoreProblem[] {
  const store = join(root, MEMORY_DIR)
  if (!existsSync(store)) return []
  const declared = new Set(declaredWardens(root))
  const out: StoreProblem[] = []
  const walk = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs).sort()) {
      const a = join(abs, name)
      const r = `${rel}/${name}`
      const st = lstatSync(a)
      if (st.isSymbolicLink()) out.push({ path: r, message: "symlink in the memory store; commit plain files" })
      else if (st.isDirectory()) walk(a, r)
      else
        readFileSync(a, "utf8")
          .split("\n")
          .forEach((l, i) => {
            if (hasSecret(l)) out.push({ path: `${r}:${i + 1}`, message: "matches a secret pattern (.githooks/pre-commit secret_patterns)" })
          })
    }
  }
  for (const name of readdirSync(store).sort()) {
    const abs = join(store, name)
    if (!lstatSync(abs).isDirectory()) continue
    if (!declared.has(name) || !NAME_RE.test(name))
      out.push({ path: `${MEMORY_DIR}/${name}`, message: "names no declared warden (keys under wardens: in .claude/wardens.yaml)" })
    const mem = join(abs, "MEMORY.md")
    if (existsSync(mem) && lstatSync(mem).isFile()) {
      const over = capProblem(readFileSync(mem, "utf8"))
      if (over !== null) out.push({ path: `${MEMORY_DIR}/${name}/MEMORY.md`, message: over })
    }
  }
  walk(store, MEMORY_DIR)
  return out
}

/** The `warden-memory` gate's verdict (shape of a builtin check result), shared by the builtin and `warden-memory check`. */
export function storeVerdict(root: string): { ok: boolean; output: string; next?: string } {
  const problems = storeProblems(root)
  if (problems.length === 0)
    return { ok: true, output: `warden memory store ok (every MEMORY.md within ${MEMORY_MAX_LINES} lines / ${MEMORY_MAX_BYTES} bytes, no secrets)` }
  return {
    ok: false,
    output: problems.map((p) => `${p.path}: ${p.message}`).join("\n"),
    next: `fix the named file under ${MEMORY_DIR}/ (prune lessons, remove the key, or rename the dir to a declared warden)`,
  }
}
