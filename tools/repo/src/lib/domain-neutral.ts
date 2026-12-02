import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"
import { matchesGlob } from "./glob.ts"
import { readManifest } from "./manifest.ts"
import { trackedFiles } from "./tracked-files.ts"

/**
 * Gate `check-domain-neutral-tools`: framework code must not name a specific MCP server or vendor tool
 * family in logic. Tool healing (argument repair, recovery hints, disclosure, the exit gate's owed tools)
 * has to work from the tool catalog and its schemas, for any server (owner rule, 2026-12-02).
 *
 * Only code counts: identifiers, string literals, template text and regex literals of the parsed file.
 * Comments and JSDoc are never visited, so a comment that cites the trace that motivated a fix is fine.
 * Data lives in `tools/repo/domain-neutral.json`.
 */

/** A legitimate, permanent use of a vendor name (a channel adapter naming its platform). */
export interface Exemption {
  id: string
  /** Repo-relative globs. */
  paths: readonly string[]
  /** Terms the exemption allows; `*` allows every term. */
  terms: readonly string[]
  reason: string
}

/** A known coupling recorded when the gate landed. The list only shrinks: an entry that no longer hits fails. */
export interface Grandfathered {
  path: string
  term: string
  reason: string
}

/** Parsed `domain-neutral.json`. */
export interface DomainNeutralManifest {
  include: readonly string[]
  exclude: readonly string[]
  /** Vendor or server names matched as a whole word segment (`notion`, `mcp__notion__search`, `GITHUB_TOKEN`). */
  terms: readonly string[]
  /** Terms that are also English words (`linear`, `slack`): matched only inside a tool-name-shaped word (`linear_create_issue`, `slackWebhook`). */
  toolShapedOnly: readonly string[]
  /** Globs no exemption may cover (tool healing and the kernel stay neutral without exception). */
  protected: readonly string[]
  exemptions: readonly Exemption[]
  grandfathered: readonly Grandfathered[]
}

/** One vendor name found in code. */
export interface DomainHit {
  file: string
  line: number
  term: string
  /** The token that carried it, truncated. */
  token: string
}

/** Gate outcome. */
export interface DomainNeutralAudit {
  fresh: readonly DomainHit[]
  /** Grandfathered entries that no longer hit (delete them). */
  stale: readonly Grandfathered[]
  /** Hits allowed by an exemption or a grandfathered entry. */
  tolerated: number
  scanned: number
}

export const MANIFEST = "domain-neutral.json"

function strList(v: unknown, what: string): readonly string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
    throw new Error(`${MANIFEST}: ${what} must be a string array`)
  return v as string[]
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string" || v.length === 0) throw new Error(`${MANIFEST}: ${what} must be a non-empty string`)
  return v
}

function objects(v: unknown, what: string): readonly Record<string, unknown>[] {
  if (!Array.isArray(v)) throw new Error(`${MANIFEST}: ${what} must be an array`)
  return v.map((e) => (typeof e === "object" && e !== null ? (e as Record<string, unknown>) : {}))
}

/** Read and validate the manifest. Throws naming the field. */
export function loadDomainNeutral(root: string): DomainNeutralManifest {
  const doc = readManifest(root, MANIFEST)
  const terms = strList(doc.terms, "terms").map((t) => t.toLowerCase())
  const toolShapedOnly = strList(doc.toolShapedOnly ?? [], "toolShapedOnly").map((t) => t.toLowerCase())
  for (const t of toolShapedOnly)
    if (!terms.includes(t)) throw new Error(`${MANIFEST}: toolShapedOnly term "${t}" is not in terms`)
  const known = (t: string, what: string): string => {
    if (t !== "*" && !terms.includes(t.toLowerCase())) throw new Error(`${MANIFEST}: ${what} names unknown term "${t}"`)
    return t.toLowerCase()
  }
  return {
    include: strList(doc.include, "include"),
    exclude: strList(doc.exclude ?? [], "exclude"),
    terms,
    toolShapedOnly,
    protected: strList(doc.protected ?? [], "protected"),
    exemptions: objects(doc.exemptions ?? [], "exemptions").map((o, i) => {
      const id = str(o.id, `exemptions[${i}].id`)
      return {
        id,
        paths: strList(o.paths, `${id}.paths`),
        terms: strList(o.terms, `${id}.terms`).map((t) => known(t, id)),
        reason: str(o.reason, `${id}.reason`),
      }
    }),
    grandfathered: objects(doc.grandfathered ?? [], "grandfathered").map((o, i) => ({
      path: str(o.path, `grandfathered[${i}].path`),
      term: known(str(o.term, `grandfathered[${i}].term`), `grandfathered[${i}]`),
      reason: str(o.reason, `grandfathered[${i}].reason`),
    })),
  }
}

/** Lower-case word segments: splits on non-alphanumerics and camelCase (`mcp__notionSearch` -> mcp, notion, search). */
export function segments(s: string): string[] {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0)
}

/** A whitespace-free word made only of name characters (`linear_create_issue`, `slackWebhook`, `mcp__x/y`). */
const TOOL_SHAPED = /^[A-Za-z0-9_\-./:@]+$/

/** Terms `token` names. Strict terms match any segment; tool-shaped-only terms need a compound name. */
export function termsIn(token: string, m: Pick<DomainNeutralManifest, "terms" | "toolShapedOnly">): string[] {
  const found = new Set<string>()
  const strict = new Set(segments(token))
  for (const t of m.terms) if (!m.toolShapedOnly.includes(t) && strict.has(t)) found.add(t)
  if (m.toolShapedOnly.length > 0) {
    for (const raw of token.split(/\s+/)) {
      const word = raw.replace(/^[('"`[{]+/, "").replace(/[)'"`\]},;!?.:]+$/, "")
      if (!TOOL_SHAPED.test(word)) continue
      const segs = segments(word)
      if (segs.length < 2) continue
      for (const t of m.toolShapedOnly) if (segs.includes(t)) found.add(t)
    }
  }
  return [...found]
}

/** Vendor names in one file's code (comments excluded by construction: only AST tokens are read). */
export function scanSource(file: string, text: string, m: Pick<DomainNeutralManifest, "terms" | "toolShapedOnly">): DomainHit[] {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  // JSDoc is never read, so skip parsing it (most of the parse cost in this JSDoc-heavy repo).
  const sf = ts.createSourceFile(
    file,
    text,
    { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone },
    false,
    kind,
  )
  const hits: DomainHit[] = []
  const visit = (n: ts.Node): void => {
    let token: string | undefined
    if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) token = n.text
    else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateLiteralToken(n) || ts.isRegularExpressionLiteral(n))
      token = n.text
    if (token !== undefined) {
      const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
      const shown = token.replace(/\s+/g, " ").slice(0, 60)
      for (const term of termsIn(token, m)) hits.push({ file, line, term, token: shown })
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return hits
}

/** Literal directory prefix of a glob (`packages/*\/src/**` -> `packages`), or `.` when it starts with a wildcard. */
function staticDir(glob: string): string {
  const parts = glob.split("/")
  const i = parts.findIndex((p) => /[*?[]/.test(p))
  const lit = (i === -1 ? parts.slice(0, -1) : parts.slice(0, i)).join("/")
  return lit === "" ? "." : lit
}

/**
 * Files the gate reads: `include` minus `exclude`, tracked or untracked-not-ignored (the `trackedFiles`
 * universe). In a git checkout only the include globs' directories are listed: listing the whole repo
 * costs ~80 ms of the 1 s pre-commit budget.
 */
export function scannedFiles(root: string, m: Pick<DomainNeutralManifest, "include" | "exclude">): string[] {
  let all: readonly string[]
  if (existsSync(join(root, ".git"))) {
    const dirs = [...new Set(m.include.map(staticDir))]
    const git = (extra: readonly string[]): string[] =>
      execFileSync("git", ["-C", root, "ls-files", "-z", ...extra, "--", ...dirs], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
        .split("\0")
        .filter((p) => p.length > 0)
    all = [...new Set([...git([]), ...git(["--others", "--exclude-standard"])])].sort()
  } else all = trackedFiles(root)
  return all.filter(
    (f) => m.include.some((g) => matchesGlob(f, g)) && !m.exclude.some((g) => matchesGlob(f, g)) && existsSync(join(root, f)),
  )
}

/** Run the gate over `root`. Throws on an invalid manifest or an exemption that covers a protected file. */
export function auditDomainNeutral(root: string, m: DomainNeutralManifest = loadDomainNeutral(root)): DomainNeutralAudit {
  const files = scannedFiles(root, m)
  for (const e of m.exemptions) {
    const covered = files.filter((f) => e.paths.some((g) => matchesGlob(f, g)))
    if (covered.length === 0) throw new Error(`${MANIFEST}: exemption ${e.id} matches no scanned file (stale; delete it)`)
    const bad = covered.find((f) => m.protected.some((g) => matchesGlob(f, g)))
    if (bad !== undefined)
      throw new Error(`${MANIFEST}: exemption ${e.id} covers protected ${bad}; tool healing and the kernel take no exemptions (fix the code)`)
  }
  const fresh: DomainHit[] = []
  const usedGrandfathered = new Set<Grandfathered>()
  let tolerated = 0
  const any = new RegExp(m.terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i")
  for (const f of files) {
    const text = readFileSync(join(root, f), "utf8")
    // Parsing is the cost (pre-commit budget is 1 s): parse only when the raw text mentions a term
    // that no exemption allows here. Exempt hits are not counted in `tolerated` when skipped.
    if (!any.test(text)) continue
    const lower = text.toLowerCase()
    const mentioned = m.terms.filter((t) => lower.includes(t))
    if (mentioned.length === 0) continue
    const exemptHere = m.exemptions.filter((e) => e.paths.some((g) => matchesGlob(f, g)))
    const isExempt = (term: string): boolean => exemptHere.some((e) => e.terms.includes("*") || e.terms.includes(term))
    if (mentioned.every(isExempt)) continue
    for (const h of scanSource(f, text, m)) {
      const exempt = isExempt(h.term)
      const known = m.grandfathered.find((g) => g.path === f && g.term === h.term)
      if (known !== undefined) usedGrandfathered.add(known)
      if (exempt || known !== undefined) tolerated++
      else fresh.push(h)
    }
  }
  const stale = m.grandfathered.filter((g) => !usedGrandfathered.has(g))
  return { fresh, stale, tolerated, scanned: files.length }
}
