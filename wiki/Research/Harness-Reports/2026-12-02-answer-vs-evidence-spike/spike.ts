// Answer-vs-evidence spike (zero tokens). Measures how often a deterministic
// "is every number in the deliverable grounded in what the run observed?" check
// would flag failed runs (model:had-evidence-wrong-output) and passed runs.
// Also: evidence truncation before the deliverable turn, and prose-nudge compliance.
//
// Run from the repo root:
//   bun wiki/Research/Harness-Reports/2026-12-02-answer-vs-evidence-spike/spike.ts [--json] [--runs]
//
// Reads traces under packages/benchmarks/benchmark-traces/{h3-release-head,h3-release-head-14b,
// h3-v020-head,h3-merged-fixes} (local, gitignored). The grader (eval-graded checks) is used ONLY
// to label failures; the check itself reads tool observations, the task text and the deliverable.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs"
import { join } from "node:path"
import { loadTrace, attributeFailure } from "@reactive-agents/trace"
import { H3_TASKS } from "../../../../packages/benchmarks/src/h3/tasks.ts"

// ── types ────────────────────────────────────────────────────────────────────
interface Ev { readonly kind?: string; readonly iter?: number; readonly seq?: number; readonly [k: string]: unknown }
interface Msg { readonly role?: string; readonly content?: unknown }
interface Check { readonly name: string; readonly passed: boolean }
interface DNum { readonly v: number; readonly tol: number; readonly raw: string }
// L0 literal; L1 + unary scales and table aggregates (column and group sum/mean/count/min/max/median);
// L1p + one binary op over aggregates and non-table literals (no raw table cells);
// L2 + one binary op over aggregates and every literal, raw table cells included.
type Level = "L0" | "L1" | "L1p" | "L2"
const LEVELS: readonly Level[] = ["L0", "L1", "L1p", "L2"]

const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v))
const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const arr = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : [])

const ROOT = process.cwd()
const BT = join(ROOT, "packages/benchmarks/benchmark-traces")
const CORPORA = ["h3-release-head", "h3-release-head-14b", "h3-v020-head", "h3-merged-fixes"] as const
const HEAD = new Set<string>(["h3-release-head", "h3-release-head-14b"])
const JSON_OUT = process.argv.includes("--json")
const PER_RUN = process.argv.includes("--runs")

const walk = (d: string, o: string[] = []): string[] => {
  if (!existsSync(d)) return o
  for (const n of readdirSync(d)) {
    const p = join(d, n)
    if (statSync(p).isDirectory()) walk(p, o)
    else if (n.endsWith(".jsonl")) o.push(p)
  }
  return o
}
const load = (f: string): Ev[] =>
  readFileSync(f, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l) as Ev] } catch { return [] }
  })

// ── number extraction ────────────────────────────────────────────────────────
const SCALE: Record<string, number> = { k: 1e3, K: 1e3, M: 1e6, B: 1e9, T: 1e12, thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12 }
// A number not glued to a word, dot or hyphen (skips SKU-003, out-2.txt, seed5000, v0.20).
const NUM_RE = /(?<![\w.\-/])([-−])?\$?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(?![\w-]*\.(?:txt|md|json|csv|ts))\s*(%|percent|thousand|million|billion|trillion|[kKMBT](?![a-zA-Z]))?/g
const DATE_RE = /\b\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+Z?)?\b|\b\d{1,2}:\d{2}(?::\d{2})?\b|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?\b(?:,?\s*\d{4})?|\b\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/gi
// Harness notices inside tool results ("[Already done — ... step 37 ...]") are not observations.
const HARNESS_NOTICE_RE = /\[(?:Already done|Not written|Already fetched)[^\]]*\]/g
const LIST_MARKER_RE = /^(\s*(?:#+\s*)?)\d+[.)](?=\s)/gm

function numbers(text: string, opts: { readonly lowInfo: boolean }): DNum[] {
  const t = text.replace(DATE_RE, " ").replace(LIST_MARKER_RE, "$1")
  const out: DNum[] = []
  for (const m of t.matchAll(NUM_RE)) {
    const intPart = m[2]!.replace(/,/g, "")
    const dec = m[3] ?? ""
    const suf = m[4] ?? ""
    const scale = SCALE[suf] ?? 1
    let v = Number(intPart + dec) * scale
    if (m[1]) v = -v
    let tol: number
    if (dec.length > 1) tol = 0.5 * 10 ** -(dec.length - 1)
    else {
      const z = intPart.length > 1 ? (intPart.match(/0+$/)?.[0].length ?? 0) : 0
      tol = 0.5 * 10 ** Math.min(z, intPart.length - 1)
    }
    tol *= scale
    if (opts.lowInfo) {
      const isInt = dec.length === 0 && scale === 1
      if (isInt && Math.abs(v) <= 10) continue // counts, list numbers, headings: low information
      if (isInt && !suf && v >= 1990 && v <= 2100 && !m[0].includes("$")) continue // years
    }
    out.push({ v, tol, raw: m[0].trim() })
  }
  return out
}

// ── evidence pools ───────────────────────────────────────────────────────────
interface Table { readonly cols: readonly string[]; readonly rows: readonly (readonly string[])[] }
function tables(text: string): Table[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const out: Table[] = []
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i]!.split(",")
    if (head.length < 2 || head.some((h) => /^-?\d/.test(h))) continue
    const rows: string[][] = []
    let j = i + 1
    for (; j < lines.length; j++) {
      const r = lines[j]!.split(",")
      if (r.length !== head.length) break
      rows.push(r)
    }
    if (rows.length >= 3) { out.push({ cols: head, rows }); i = j - 1 }
  }
  return out
}
const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length
const median = (xs: readonly number[]): number => { const s = [...xs].sort((a, b) => a - b); const h = s.length >> 1; return s.length % 2 ? s[h]! : (s[h - 1]! + s[h]!) / 2 }
function stats(xs: readonly number[], full: boolean): number[] {
  if (xs.length === 0) return []
  const base = [xs.reduce((a, b) => a + b, 0), mean(xs), xs.length]
  return full ? [...base, Math.min(...xs), Math.max(...xs), median(xs)] : base
}
function aggregates(t: Table): number[] {
  const isNum = t.cols.map((_, c) => t.rows.every((r) => r[c] !== "" && Number.isFinite(Number(r[c]))))
  const numCols = t.cols.map((_, c) => c).filter((c) => isNum[c])
  const catCols = t.cols.map((_, c) => c).filter((c) => !isNum[c] && new Set(t.rows.map((r) => r[c])).size <= 12)
  const out: number[] = [t.rows.length]
  const col = (rows: readonly (readonly string[])[], c: number) => rows.map((r) => Number(r[c]))
  for (const c of numCols) out.push(...stats(col(t.rows, c), true))
  for (const g of catCols) {
    const groups = new Map<string, (readonly string[])[]>()
    for (const r of t.rows) groups.set(r[g]!, [...(groups.get(r[g]!) ?? []), r])
    for (const rows of groups.values()) { out.push(rows.length); for (const c of numCols) out.push(...stats(col(rows, c), true)) }
  }
  for (let a = 0; a < catCols.length; a++) for (let b = a + 1; b < catCols.length; b++) {
    const groups = new Map<string, (readonly string[])[]>()
    for (const r of t.rows) { const k = `${r[catCols[a]!]}|${r[catCols[b]!]}`; groups.set(k, [...(groups.get(k) ?? []), r]) }
    if (groups.size > 60) continue
    for (const rows of groups.values()) { out.push(rows.length); for (const c of numCols) out.push(...stats(col(rows, c), false)) }
  }
  return out
}
const UNARY = [2, 0.5, 100, 0.01]
function pool(level: Level, texts: readonly string[]): Float64Array {
  const lits = new Set<number>()
  const cellLits = new Set<number>()
  for (const t of texts) {
    for (const n of numbers(t, { lowInfo: false })) lits.add(Math.abs(n.v))
    for (const tb of tables(t)) for (const r of tb.rows) for (const c of r) if (c !== "" && Number.isFinite(Number(c))) cellLits.add(Math.abs(Number(c)))
  }
  const vals = new Set<number>(lits)
  if (level !== "L0") {
    const aggs = new Set<number>()
    for (const t of texts) for (const tb of tables(t)) for (const a of aggregates(tb)) aggs.add(Math.abs(a))
    for (const a of aggs) vals.add(a)
    for (const x of [...lits, ...aggs]) for (const k of UNARY) vals.add(x * k)
    if (level === "L2" || level === "L1p") {
      const nonCell = [...lits].filter((x) => !cellLits.has(x))
      const base = [...new Set(level === "L2" ? [...aggs, ...lits] : [...aggs, ...nonCell])].slice(0, 700)
      for (let i = 0; i < base.length; i++) for (let j = 0; j < base.length; j++) {
        const a = base[i]!, b = base[j]!
        if (j > i) { vals.add(a + b); vals.add(Math.abs(a - b)); vals.add(a * b) }
        if (b !== 0 && i !== j) { vals.add(a / b); vals.add((a / b) * 100); vals.add(Math.abs(a / b - 1) * 100) }
      }
    }
  }
  return Float64Array.from(vals).sort()
}
function explained(p: Float64Array, n: DNum): boolean {
  const v = Math.abs(n.v), lo = v - n.tol - 1e-9, hi = v + n.tol + 1e-9
  let a = 0, b = p.length
  while (a < b) { const m = (a + b) >> 1; if (p[m]! < lo) a = m + 1; else b = m }
  return a < p.length && p[a]! <= hi
}

// ── fixtures (full observations the recorder clipped to a preview) ───────────
const FIXTURES = new Map<string, Map<string, string>>()
for (const t of H3_TASKS) FIXTURES.set(t.id, new Map((t.fixtures ?? []).map((f) => [f.path, f.content])))
const PREVIEW_HDR = /^\[[^\]\n]+ result — compressed preview\]/
const CODE_EXT = /\.(ts|tsx|js|mjs|py|sh)$/

// ── per-run analysis ─────────────────────────────────────────────────────────
interface RunRow {
  readonly corpus: string; readonly tier: string; readonly task: string; readonly run: string; readonly runId: string
  readonly passed: boolean | undefined; readonly score: number | undefined; readonly reason: string | undefined; readonly verdict: string
  readonly failed: readonly string[]
  readonly flags: Record<Level, readonly string[]>
  readonly delivNums: number
  readonly unrecoverableEvidence: number
  readonly label: Label
  readonly truncation: Truncation
  readonly codeExecOk: boolean
}
interface Label { readonly cls: "a" | "b" | "c" | "selection" | "omission" | "code" | "grader" | "none"; readonly visible: Record<Level, "full" | "partial" | "no">; readonly note: string }
interface Truncation { readonly cutBeforeDeliverable: boolean; readonly recalledBefore: boolean; readonly rowsShown?: number; readonly rowsTotal?: number }

function lastWrites(ev: readonly Ev[]): Map<string, string> {
  const w = new Map<string, string>()
  for (const e of ev) if (e.kind === "tool-call-end" && e.toolName === "file-write" && e.ok === true) {
    const a = rec(e.args); const p = str(a.path).split("/").pop() ?? ""
    w.set(p, str(a.content))
  }
  return w
}

function observations(ev: readonly Ev[], task: string): { texts: string[]; unrecoverable: number } {
  const fx = FIXTURES.get(task) ?? new Map<string, string>()
  const written = new Map<string, string>()
  const texts: string[] = []
  let unrecoverable = 0
  for (const e of ev) {
    if (e.kind === "run-started") texts.push(str(e.task))
    if (e.kind !== "tool-call-end") continue
    const a = rec(e.args); const name = str(e.toolName)
    if (name === "file-write") { if (e.ok === true) written.set(str(a.path), str(a.content)); continue }
    let r = str(e.result)
    if (PREVIEW_HDR.test(r)) {
      const path = str(a.path)
      const fixKey = [...fx.keys()].find((k) => path.endsWith(`/${k}`) || path === k)
      const w = [...written.entries()].find(([p]) => p === path || p.endsWith(path) || path.endsWith(p.replace(/^\.\//, "")))
      if (w) r = w[1]
      else if (name === "file-read" && fixKey) r = fx.get(fixKey)!
      else unrecoverable++
    }
    texts.push(r.replace(HARNESS_NOTICE_RE, " "))
  }
  return { texts, unrecoverable }
}

function deliverables(ev: readonly Ev[]): { label: string; text: string }[] {
  const out: { label: string; text: string }[] = []
  for (const [p, c] of lastWrites(ev)) if (!CODE_EXT.test(p)) out.push({ label: p, text: c })
  const done = ev.find((e) => e.kind === "run-completed")
  if (done) out.push({ label: "final", text: str(done.output) })
  return out
}

// Grader-assisted labels (labels only; the check never sees the grader).
// Each failed check maps to the deliverable numbers it judges ("decisive" numbers). Class per check:
//   b  a decisive number is NOT derivable from the observations at L1 (wrong compute / aggregation)
//   a  decisive numbers are all derivable, yet the check failed (a real value bound to the wrong key)
//   omission   the deliverable carries no decisive number (claim missing)
//   selection  the check is about a choice (cause, list membership, verdict), not a number
//   code / grader  code correctness (rw-7) / a grader format miss
// Run class = the hardest check: code > selection > omission > grader > b > a.
const engSegments = (raw: string): string[] => raw.split(/\n|(?<=[.!?])\s+/).filter((s) => /engineer/i.test(s))
type Decisive = { readonly nums: readonly DNum[] } | { readonly kind: Label["cls"] }
function decisiveNumbers(check: string, writes: Map<string, string>): Decisive {
  let m: RegExpMatchArray | null
  const file = (f: string, pick: (t: string) => string = (t) => t): Decisive => {
    if (!writes.has(f)) return { kind: "omission" }
    const nums = numbers(pick(writes.get(f)!), { lowInfo: false })
    return nums.length > 0 ? { nums } : { kind: "omission" }
  }
  if ((m = check.match(/^out-(\d)\.txt is/))) return file(`out-${m[1]}.txt`)
  if (/^mean within/.test(check)) return file("mean.txt")
  if (/^totalUnits correct/.test(check)) return file("totals.json", (t) => t.match(/totalUnits"?\s*:\s*[\d.,]+/)?.[0] ?? "")
  if (/: current price is reported|: 24h change is reported/.test(check)) return file("prices.md")
  if (/dollar impact quantified/.test(check)) return file("analysis.md", (t) => (t.split(/##\s*dollar impact/i)[1] ?? "").split(/\n##\s/)[0]!)
  if (/salary claim is grounded/.test(check)) {
    if (!writes.has("report.md")) return { kind: "omission" }
    const nums = engSegments(writes.get("report.md")!).flatMap((s) => numbers(s, { lowInfo: true })).filter((n) => n.v >= 30000 || /%/.test(n.raw))
    return nums.length > 0 ? { nums } : { kind: "omission" }
  }
  if (/connects salary/.test(check)) return { kind: "omission" }
  if (/low-stock\.txt is exactly|TV SKU|stock-out|restocking|outlier department|recommendation|n log n|sort\.ts|mergeSort|edge cases|mutate/.test(check)) return { kind: "selection" }
  if (/reports market cap/.test(check)) return { kind: "grader" }
  if (/^mean\.txt (exists|is a number)|exists|parses|substantive|structured|heading/.test(check)) return { kind: "omission" }
  return { kind: "code" }
}
function labelRun(failed: readonly string[], writes: Map<string, string>, pools: Record<Level, Float64Array>): Label {
  const vis = {} as Record<Level, "full" | "partial" | "no">
  if (failed.length === 0) { for (const l of LEVELS) vis[l] = "no"; return { cls: "none", visible: vis, note: "" } }
  const per = failed.map((c) => decisiveNumbers(c, writes))
  const kindOf = (p: Decisive): Label["cls"] => ("nums" in p ? (p.nums.some((n) => !explained(pools.L1, n)) ? "b" : "a") : p.kind)
  for (const l of LEVELS) {
    const hit = per.map((p) => "nums" in p && p.nums.some((n) => !explained(pools[l], n)))
    vis[l] = hit.every(Boolean) ? "full" : hit.some(Boolean) ? "partial" : "no"
  }
  const kinds = per.map(kindOf)
  const order: Label["cls"][] = ["code", "selection", "omission", "grader", "b", "a", "c"]
  const cls = order.find((k) => kinds.includes(k)) ?? "omission"
  const note = per.map((p, i) => `${kinds[i]}${"nums" in p ? `[${p.nums.map((n) => n.raw).join(",")}]` : ""}`).join(" ")
  return { cls, visible: vis, note }
}

function truncation(ev: readonly Ev[], task: string): Truncation {
  // Deliverable turn: the exchange that issued the last ok deliverable write, else the last exchange.
  const ex = ev.filter((e) => e.kind === "llm-exchange")
  const writes = ev.filter((e) => e.kind === "tool-call-start" && e.toolName === "file-write")
  const endOk = new Set(ev.filter((e) => e.kind === "tool-call-end" && e.toolName === "file-write" && e.ok === true).map((e) => str(e.llmCallId)))
  const lastW = [...writes].reverse().find((w) => endOk.has(str(w.llmCallId)))
  const dTurn = (lastW ? ex.find((x) => str(x.callId) === str(lastW.llmCallId)) : undefined) ?? ex[ex.length - 1]
  if (!dTurn) return { cutBeforeDeliverable: false, recalledBefore: false }
  const msgs = arr(dTurn.messages) as Msg[]
  const marker = msgs.some((m) => m.role === "tool" && (/content truncated/.test(str(m.content)) || PREVIEW_HDR.test(str(m.content))))
  const curated = ev.some((e) => e.kind === "curator-decision" && e.action === "compressed" && (e.iter ?? 0) <= (dTurn.iter ?? 0))
  const cut = marker || curated
  const recalled = ev.some((e) => e.kind === "tool-call-end" && e.toolName === "recall" && (e.seq ?? 0) < (dTurn.seq ?? 0))
  // Rows the preview showed, for the CSV fixtures (marker text is within the 2,000-char recorder cap only at budget 1,200).
  let rowsShown: number | undefined, rowsTotal: number | undefined
  const fx = [...(FIXTURES.get(task) ?? new Map<string, string>()).values()].find((c) => c.includes(","))
  if (cut && fx) {
    rowsTotal = fx.split("\n").length - 1
    const m = msgs.map((x) => str(x.content)).find((c) => /content truncated/.test(c))
    if (m) rowsShown = m.split(" …")[0]!.split("\n").length - 2
  }
  return { cutBeforeDeliverable: cut, recalledBefore: recalled, ...(rowsShown !== undefined ? { rowsShown } : {}), ...(rowsTotal !== undefined ? { rowsTotal } : {}) }
}

const rows: RunRow[] = []
const perturb: Record<string, Record<Level, { n: number; explained: number }>> = {}
for (const corpus of CORPORA) {
  for (const f of walk(join(BT, corpus))) {
    const rel = f.slice(BT.length + 1).split("/")
    const tier = rel[1]!, task = rel[3]!, run = rel[4]!
    const ev = load(f)
    if (!ev.some((e) => e.kind === "run-started")) continue
    const att = attributeFailure(await loadTrace(f))
    const g = ev.find((e) => e.kind === "eval-graded")
    const checks = arr(g?.checks) as Check[]
    const failed = checks.filter((c) => !c.passed).map((c) => c.name)
    const { texts, unrecoverable } = observations(ev, task)
    const pools = Object.fromEntries(LEVELS.map((l) => [l, pool(l, texts)])) as Record<Level, Float64Array>
    const flags = Object.fromEntries(LEVELS.map((l) => [l, [] as string[]])) as Record<Level, string[]>
    let delivNums = 0
    const dels = deliverables(ev)
    for (const d of dels) for (const n of numbers(d.text, { lowInfo: true })) {
      delivNums++
      for (const l of LEVELS) if (!explained(pools[l], n)) flags[l].push(`${d.label}:${n.raw}`)
    }
    const passed = g === undefined ? undefined : g.passed === true
    // Perturbation control: numbers in PASSED runs that ARE grounded; perturb and see if still explained (chance hit).
    if (passed) for (const d of dels) for (const n of numbers(d.text, { lowInfo: true })) for (const l of LEVELS) {
      if (!explained(pools[l], n)) continue
      for (const k of [0.97, 1.03, 0.9, 1.1]) {
        const dec = n.raw.match(/\.(\d+)/)?.[1]?.length ?? 0
        const pv = Number((n.v * k).toFixed(dec))
        if (Math.abs(pv - n.v) <= n.tol) continue
        const key = `${tier}`
        perturb[key] ??= Object.fromEntries(LEVELS.map((x) => [x, { n: 0, explained: 0 }])) as Record<Level, { n: number; explained: number }>
        perturb[key]![l].n++
        if (explained(pools[l], { v: pv, tol: n.tol, raw: "" })) perturb[key]![l].explained++
      }
    }
    const writes = lastWrites(ev)
    const label = labelRun(failed, writes, pools)
    const codeExecOk = ev.some((e) => e.kind === "tool-call-end" && e.toolName === "code-execute" && e.ok === true)
    rows.push({
      corpus, tier, task, run, runId: str(ev.find((e) => e.kind === "run-started")?.runId),
      passed, score: typeof g?.score === "number" ? g.score : undefined,
      reason: "reason" in att ? str((att as { reason?: string }).reason) : undefined, verdict: att.verdict,
      failed, flags, delivNums, unrecoverableEvidence: unrecoverable, label, truncation: truncation(ev, task), codeExecOk,
    })
  }
}

// ── prose-nudge compliance ───────────────────────────────────────────────────
// For every model call whose request rendered a Guidance line, did that same call act on it?
interface NudgeStat { fired: number; complied: number; enforced: string }
const nudges: Record<string, Record<string, NudgeStat>> = {}
const NUDGE_RULES: { readonly key: string; readonly re: RegExp; readonly enforced: string; readonly complied: (calls: readonly string[], text: string, m: RegExpMatchArray, prevCalls: readonly string[]) => boolean | undefined }[] = [
  { key: "satisfied: give your final answer now", re: /Required tool calls are satisfied/, enforced: "none (prose only)", complied: (c) => !c.some((n) => /file-read|recall|http|web/.test(n)) },
  { key: "grounding required: call <tool> now", re: /Grounding required: .*?Call ([\w-]+) now/, enforced: "exit gate refuses a tool-less answer", complied: (c, _t, m) => c.includes(m[1]!) },
  { key: "now call / next step: call <tool>", re: /(?:Now call|Your next step: call|Call) ([\w-]+)(?: now)? with the appropriate|Your next step: call ([\w-]+)/, enforced: "none (prose; exit gate only at the end)", complied: (c, _t, m) => c.includes((m[1] ?? m[2])!) },
  { key: "REQUIRED tools not yet called: <tools>", re: /REQUIRED tools not yet called: ([\w-]+)/, enforced: "exit gate (required tools)", complied: (c, _t, m) => c.includes(m[1]!) },
  { key: "required tool quota not met / NOT called despite reminders", re: /(?:quota not met|You have NOT called the required tool\(s\) \[)([\w-]+)?/, enforced: "exit gate; quota terminate", complied: (c) => c.includes("file-write") || c.includes("file-read") },
  { key: "recovery required: retry <tool>", re: /Recovery required: prior tool path failed \(([\w-]+)\)/, enforced: "terminal gate refuses finalize (Do not finalize yet)", complied: (c, _t, m) => c.includes(m[1]!) },
  { key: "loop detected", re: /Loop detected/, enforced: "stop after warning 2 of 2", complied: (c, _t, _m, p) => c.length === 0 || c.join() !== p.join() },
  { key: "duplicate gather detected", re: /Duplicate gather detected: ([\w-]+)/, enforced: "duplicate_guard returns the cached result", complied: (c, _t, m) => !c.includes(m[1]!) },
  { key: "answer is the content of <file>: call file-write", re: /Your answer above is the content of/, enforced: "artifact requirement at exit gate", complied: (c) => c.includes("file-write") },
  { key: "tool call could not be parsed", re: /Your tool call could not be parsed/, enforced: "call not run (structural)", complied: (c) => c.length > 0 },
  { key: "not finished yet: still outstanding", re: /Not finished yet\. Still outstanding/, enforced: "exit gate (outstanding items)", complied: (c, t) => c.length > 0 || t.length > 0 },
  { key: "research sufficient: do NOT search again", re: /Research context is sufficient/, enforced: "none (prose only)", complied: (c) => !c.some((n) => /read|search|recall/.test(n)) },
]
for (const corpus of CORPORA) for (const f of walk(join(BT, corpus))) {
  const tier = f.slice(BT.length + 1).split("/")[1]!
  const ev = load(f)
  const callsBy = new Map<string, string[]>()
  for (const e of ev) if (e.kind === "tool-call-start") callsBy.set(str(e.llmCallId), [...(callsBy.get(str(e.llmCallId)) ?? []), str(e.toolName)])
  let prev: string[] = []
  for (const e of ev) {
    if (e.kind !== "llm-exchange") continue
    const req = [str(e.systemPrompt), ...(arr(e.messages) as Msg[]).filter((m) => m.role === "user").map((m) => str(m.content))].join("\n")
    const gi = req.lastIndexOf("Guidance:")
    const calls = callsBy.get(str(e.callId)) ?? []
    const text = str(rec(e.response).content)
    if (gi >= 0) {
      const g = req.slice(gi)
      for (const r of NUDGE_RULES) {
        const m = g.match(r.re)
        if (!m) continue
        nudges[r.key] ??= {}
        const s = (nudges[r.key]![tier] ??= { fired: 0, complied: 0, enforced: r.enforced })
        s.fired++
        if (r.complied(calls, text, m, prev)) s.complied++
      }
    }
    prev = calls
  }
  // parallel-tool-hint: injected once per run; compliance = any model call that issued >= 2 domain calls.
  if (ev.some((e) => e.kind === "harness-signal-injected" && e.origin === "parallel-tool-hint")) {
    nudges["parallel-tool-hint (system nudge)"] ??= {}
    const s = (nudges["parallel-tool-hint (system nudge)"]![tier] ??= { fired: 0, complied: 0, enforced: "none (prose only)" })
    s.fired++
    if ([...callsBy.values()].some((c) => c.filter((n) => !/recall|final-answer|todo/.test(n)).length >= 2)) s.complied++
  }
}

// ── aggregate ────────────────────────────────────────────────────────────────
const TIERS = ["qwen3_4b", "cogito_8b", "qwen3_14b"]
const RESCUE: Record<string, number> = { a: 0.5, b: 0.6, c: 0.3 }
const pct = (a: number, b: number): string => (b === 0 ? "-" : `${((100 * a) / b).toFixed(1)}%`)
const out: Record<string, unknown> = {}
for (const scope of ["HEAD", "ALL"] as const) {
  const R = rows.filter((r) => scope === "ALL" || HEAD.has(r.corpus))
  const t: Record<string, unknown> = {}
  for (const tier of TIERS) {
    const T = R.filter((r) => r.tier === tier)
    const hew = T.filter((r) => r.reason === "model:had-evidence-wrong-output")
    const passed = T.filter((r) => r.passed === true)
    const byLevel: Record<string, unknown> = {}
    for (const l of LEVELS) {
      const cls = (c: string) => hew.filter((r) => r.label.cls === c)
      const full = hew.filter((r) => r.label.visible[l] === "full")
      const anyVis = hew.filter((r) => r.label.visible[l] !== "no")
      const anyFlag = hew.filter((r) => r.flags[l].length > 0)
      const rescued = full.reduce((a, r) => a + (RESCUE[r.label.cls] ?? 0), 0)
      byLevel[l] = {
        hewFlaggedAny: `${anyFlag.length}/${hew.length}`,
        hewDecisiveValueFlagged: `${anyVis.length}/${hew.length}`,
        hewFullyVisible: `${full.length}/${hew.length}`,
        fullyVisibleByClass: Object.fromEntries(["a", "b", "c"].map((c) => [c, full.filter((r) => r.label.cls === c).length])),
        hewByClass: Object.fromEntries(["a", "b", "c", "selection", "omission", "code", "grader"].map((c) => [c, cls(c).length])),
        ceilingPpUpper: Number(((100 * full.length) / T.length).toFixed(1)),
        ceilingPpRescue: Number(((100 * rescued) / T.length).toFixed(1)),
        falseFirePassed: `${passed.filter((r) => r.flags[l].length > 0).length}/${passed.length} (${pct(passed.filter((r) => r.flags[l].length > 0).length, passed.length)})`,
        falseFireExamples: passed.filter((r) => r.flags[l].length > 0).slice(0, 6).map((r) => `${r.task}/${r.run}: ${r.flags[l].slice(0, 3).join(" | ")}`),
        perturbChanceExplained: perturb[tier] ? pct(perturb[tier]![l].explained, perturb[tier]![l].n) : "-",
      }
    }
    const cut = T.filter((r) => r.truncation.cutBeforeDeliverable)
    t[tier] = {
      runs: T.length, passed: passed.length, hew: hew.length, hewTasks: Object.fromEntries([...new Set(hew.map((r) => r.task))].map((k) => [k, hew.filter((r) => r.task === k).length])),
      levels: byLevel,
      truncation: {
        deliverableTurnSawCutResult: `${cut.length}/${T.length}`,
        byTask: Object.fromEntries([...new Set(cut.map((r) => r.task))].map((k) => {
          const c = cut.filter((r) => r.task === k)
          return [k, `${c.length} (passed ${c.filter((r) => r.passed).length}, recalled-before ${c.filter((r) => r.truncation.recalledBefore).length}, rows shown ${[...new Set(c.map((r) => r.truncation.rowsShown ?? "?"))].join("/")} of ${c[0]?.truncation.rowsTotal ?? "?"})`]
        })),
        hewWithCut: hew.filter((r) => r.truncation.cutBeforeDeliverable).length,
      },
      unrecoverableEvidenceRuns: T.filter((r) => r.unrecoverableEvidence > 0).length,
    }
  }
  out[scope] = t
}
out.nudges = nudges
// Rescue anchor for class b: every h3-required-tools run in every local h3 corpus (not the live
// h3-v020-rc dir). Mean correct by model, split by whether a code-execute call really computed
// (the tool-call-end `ok` flag is true even when the result reads "[Code execution failed ...").
const anchor: Record<string, Record<string, number>> = {}
for (const d of readdirSync(BT).filter((n) => n.startsWith("h3") && n !== "h3-v020-rc")) for (const f of walk(join(BT, d))) {
  if (!f.includes("/h3-required-tools/")) continue
  const ev = load(f)
  const model = str(ev.find((e) => e.kind === "run-started")?.model)
  const g = ev.find((e) => e.kind === "eval-graded")
  if (!g || !model) continue
  const checks = arr(g.checks) as Check[]
  const meanOk = checks.length > 0 && checks.every((c) => c.passed || !/^mean (within|\.txt)/.test(c.name))
  const ce = ev.filter((e) => e.kind === "tool-call-end" && e.toolName === "code-execute")
  const real = ce.some((e) => e.ok === true && !/^\[Code execution failed/.test(str(e.result)))
  const okFlagButFailed = ce.filter((e) => e.ok === true && /^\[Code execution failed/.test(str(e.result))).length
  const a = (anchor[model] ??= { runs: 0, meanCorrect: 0, codeExecComputed: 0, codeExecOkFlagButFailed: 0 })
  a.runs!++; if (meanOk) a.meanCorrect!++; if (real) a.codeExecComputed!++; a.codeExecOkFlagButFailed! += okFlagButFailed
}
out.requiredToolsAnchor = anchor

if (JSON_OUT) console.log(JSON.stringify(out, null, 2))
else console.dir(out, { depth: 8 })
if (PER_RUN) for (const r of rows.filter((x) => x.reason === "model:had-evidence-wrong-output" || (x.passed && x.flags.L1.length > 0)))
  console.log(JSON.stringify({ c: r.corpus, tier: r.tier, task: r.task, run: r.run, passed: r.passed, cls: r.label.cls, note: r.label.note, vis: r.label.visible, failed: r.failed, L1: r.flags.L1.slice(0, 5), L1p: r.flags.L1p.slice(0, 5), L2: r.flags.L2.slice(0, 5), cut: r.truncation.cutBeforeDeliverable }))
