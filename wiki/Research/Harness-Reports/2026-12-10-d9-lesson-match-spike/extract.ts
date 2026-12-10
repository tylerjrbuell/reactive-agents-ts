// Zero-token spike: would a tool-argument lesson learned from earlier runs match later
// argument-validation failures? Usage: bun extract.ts <out.json> [--post-hint] [--real-only] <dirs/files...>
import { readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseTrace } from "../../../../packages/trace/src/replay"
import { isReplacedCall } from "../../../../packages/trace/src/replaced-call"
import { readFileSync } from "node:fs"

const HINT_TS = Date.parse("2026-12-01T20:49:52-05:00") // dc7cab369 commit time
const ARG_ERR = new RegExp(
  [
    "input validation", "validation (?:error|failed)", "invalid (?:arguments?|input|params?|parameters?)",
    "missing required (?:parameter|argument|field|property)", "unrecognized key", "unknown (?:parameter|argument|property)",
    "parameter \"[^\"]+\" (?:expected|must be)", "expected [a-z\"]+, (?:got|received)", "does not match (?:the )?schema", "-32602",
    "expects its arguments as a json object", "failed validation",
  ].join("|"), "i")

const argv = process.argv.slice(2)
const out = argv.shift()!
const postHint = argv.includes("--post-hint")
const realOnly = argv.includes("--real-only")
const roots = argv.filter((a) => !a.startsWith("--"))

const walk = (p: string, acc: string[]): string[] => {
  let st
  try { st = statSync(p) } catch { return acc }
  if (st.isDirectory()) for (const n of readdirSync(p)) walk(join(p, n), acc)
  else if (p.endsWith(".jsonl")) acc.push(p)
  return acc
}
const files = roots.flatMap((r) => walk(r, []))

type Call = { tool: string; ok: boolean; args: unknown; error: string }
type Run = { runId: string; start: number; provider: string; calls: Call[] }
const runs = new Map<string, Run>()
const skipped: Record<string, number> = {}
let unreadable = 0, nonRunFiles = 0
for (const f of files) {
  let text: string
  try { text = readFileSync(f, "utf8") } catch { unreadable++; continue }
  const t = parseTrace(text)
  for (const [k, v] of Object.entries(t.skipped ?? {})) skipped[k] = (skipped[k] ?? 0) + (v as number)
  if (t.events.length === 0) { nonRunFiles++; continue }
  // a file can hold several runs (sub-agents); group by runId
  for (const e of t.events) {
    let r = runs.get(e.runId)
    if (e.kind === "run-started") {
      if (!r) { r = { runId: e.runId, start: e.timestamp, provider: String((e as { provider?: unknown }).provider ?? ""), calls: [] }; runs.set(e.runId, r) }
      else { r.start = Math.min(r.start, e.timestamp); r.provider = String((e as { provider?: unknown }).provider ?? r.provider) }
      continue
    }
    if (e.kind !== "tool-call-end") continue
    if (!r) { r = { runId: e.runId, start: e.timestamp, provider: "", calls: [] }; runs.set(e.runId, r) }
    if (isReplacedCall(e) || e.notExecuted === true) continue
    r.calls.push({ tool: e.toolName, ok: e.ok === true, args: e.args ?? {}, error: String(e.error ?? "") })
  }
}

const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x)
const keySet = (a: unknown): string => isObj(a) ? Object.keys(a).sort().join(",") : `<${Array.isArray(a) ? "array" : typeof a}>`
function shape(v: unknown, path = "", acc: string[] = []): string[] {
  if (Array.isArray(v)) { if (v.length === 0) acc.push(`${path || "$"}:array(empty)`); v.slice(0, 3).forEach((x) => shape(x, `${path}[]`, acc)); return acc }
  if (isObj(v)) { const en = Object.entries(v); if (en.length === 0) acc.push(`${path || "$"}:object(empty)`); for (const [k, x] of en) shape(x, path ? `${path}.${k}` : k, acc); return acc }
  acc.push(`${path || "$"}:${v === null ? "null" : typeof v}`); return acc
}
const shapeSig = (a: unknown): string => [...new Set(shape(a))].sort().join("|")

let list = [...runs.values()].filter((r) => r.calls.length > 0)
if (realOnly) list = list.filter((r) => !["test", ""].includes(r.provider))
if (postHint) list = list.filter((r) => r.start >= HINT_TS)
list.sort((a, b) => a.start - b.start)
const cut = Math.floor(list.length * 0.7)
const train = list.slice(0, cut), test = list.slice(cut)

type Pair = { tool: string; failKeys: string; succShape: string; succKeys: string }
// failures = arg-validation failures; pair each with the next success of the same tool in the run
const failuresOf = (r: Run) => r.calls.flatMap((c, i) => {
  if (c.ok || !ARG_ERR.test(c.error)) return []
  const next = r.calls.slice(i + 1).find((x) => x.tool === c.tool && x.ok)
  return [{ tool: c.tool, failKeys: keySet(c.args), next }]
})
const lessons = new Map<string, Set<string>>() // tool|failKeys -> set of success shapes
const lessonRuns = new Map<string, Set<string>>() // tool -> runIds
for (const r of train) for (const f of failuresOf(r)) {
  if (!f.next) continue
  const k = `${f.tool}|${f.failKeys}`
  if (!lessons.has(k)) lessons.set(k, new Set())
  lessons.get(k)!.add(shapeSig(f.next.args))
  if (!lessonRuns.has(f.tool)) lessonRuns.set(f.tool, new Set())
  lessonRuns.get(f.tool)!.add(r.runId)
}

type Row = { failures: number; matched: number; checkable: number; validated: number; matchedToolOnly: number }
const per = new Map<string, Row>()
const row = (t: string): Row => { let x = per.get(t); if (!x) { x = { failures: 0, matched: 0, checkable: 0, validated: 0, matchedToolOnly: 0 }; per.set(t, x) } return x }
const toolHasLesson = new Set([...lessons.keys()].map((k) => k.split("|")[0]!))
const testRunsWithFailure = new Set<string>()
for (const r of test) for (const f of failuresOf(r)) {
  testRunsWithFailure.add(r.runId)
  const x = row(f.tool); x.failures++
  if (toolHasLesson.has(f.tool)) x.matchedToolOnly++
  const shapes = lessons.get(`${f.tool}|${f.failKeys}`)
  if (!shapes) continue
  x.matched++
  if (!f.next) continue
  x.checkable++
  // validates: remembered shape (any recorded for this key) equals the shape that succeeded later
  if (shapes.has(shapeSig(f.next.args))) x.validated++
}
const sum = (f: (r: Row) => number) => [...per.values()].reduce((a, r) => a + f(r), 0)
const trainFail = train.flatMap(failuresOf)
const res = {
  mode: { postHint, realOnly }, files: files.length, unreadable, nonRunFiles, skipped,
  runsWithCalls: list.length, train: train.length, test: test.length,
  trainSpan: [train[0]?.start, train.at(-1)?.start], testSpan: [test[0]?.start, test.at(-1)?.start],
  trainArgFailures: trainFail.length, trainRecovered: trainFail.filter((f) => f.next).length,
  lessonKeys: lessons.size, lessonTools: lessonRuns.size, lessonRunsTotal: new Set([...lessonRuns.values()].flatMap((s) => [...s])).size,
  testFailures: sum((r) => r.failures), matched: sum((r) => r.matched), matchedToolOnly: sum((r) => r.matchedToolOnly),
  checkable: sum((r) => r.checkable), validated: sum((r) => r.validated),
  testRunsWithFailure: testRunsWithFailure.size,
  perTool: Object.fromEntries([...per.entries()].sort((a, b) => b[1].failures - a[1].failures)),
  lessonRunsPerTool: Object.fromEntries([...lessonRuns.entries()].map(([k, v]) => [k, v.size])),
}
writeFileSync(out, JSON.stringify(res, null, 2))
console.log(JSON.stringify({ ...res, perTool: undefined, lessonRunsPerTool: undefined }, null, 1))
console.log("perTool", JSON.stringify(res.perTool))
