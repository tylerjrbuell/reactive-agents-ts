// Per-tier summary of two H3 results files (baseline, head): solved, mean graded
// accuracy, billed tokens per solved task, per-task solved counts, and how often
// each new fix's trace signal fired. Zero tokens; reads results + traces.
//
//   bun .../scripts/stats.ts <baseline.json> <head.json>
import { readFileSync, existsSync } from "node:fs"
import { loadTrace } from "@reactive-agents/trace"

interface Cell { readonly cellId: string; readonly tier: string; readonly taskId: string; readonly run: number; readonly solved: boolean; readonly accuracy: number | null; readonly status: string; readonly billedTokens?: number | null; readonly tokens?: number; readonly traceFile?: string | null }
const load = (p: string): Cell[] => (JSON.parse(readFileSync(p, "utf8")) as { cells: Cell[] }).cells
const [basePath, headPath] = process.argv.slice(2)
if (!basePath || !headPath) { console.error("usage: stats.ts <baseline.json> <head.json>"); process.exit(2) }
const base = basePath.split(",").flatMap(load), head = load(headPath)
const ids = new Set(head.map((c) => c.cellId))
const paired = base.filter((c) => ids.has(c.cellId))
const tok = (c: Cell): number => c.billedTokens ?? c.tokens ?? 0

function summary(cells: readonly Cell[]): string {
  const solved = cells.filter((c) => c.solved).length
  const accs = cells.filter((c) => c.accuracy !== null).map((c) => c.accuracy as number)
  const meanAcc = accs.length ? accs.reduce((a, b) => a + b, 0) / accs.length : NaN
  const tokens = cells.reduce((a, c) => a + tok(c), 0)
  const errors = cells.filter((c) => c.status !== "pass").length
  return `${solved}/${cells.length} solved, mean acc ${meanAcc.toFixed(3)}, billed ${tokens}, per solved ${solved ? Math.round(tokens / solved) : "-"}, non-pass ${errors}`
}

for (const tier of [...new Set(head.map((c) => c.tier))]) {
  const b = paired.filter((c) => c.tier === tier), h = head.filter((c) => c.tier === tier)
  console.log(`\n## ${tier}\nbaseline: ${summary(b)}\nhead:     ${summary(h)}`)
  console.log("| task | v0.19 solved | head solved | v0.19 mean acc | head mean acc | v0.19 tok/cell | head tok/cell |\n|---|---|---|---|---|---|---|")
  for (const t of [...new Set(h.map((c) => c.taskId))]) {
    const bt = b.filter((c) => c.taskId === t), ht = h.filter((c) => c.taskId === t)
    const m = (xs: readonly Cell[]): string => { const a = xs.filter((c) => c.accuracy !== null).map((c) => c.accuracy as number); return a.length ? (a.reduce((x, y) => x + y, 0) / a.length).toFixed(2) : "-" }
    const tk = (xs: readonly Cell[]): number => (xs.length ? Math.round(xs.reduce((a, c) => a + tok(c), 0) / xs.length) : 0)
    console.log(`| ${t} | ${bt.filter((c) => c.solved).length}/${bt.length} | ${ht.filter((c) => c.solved).length}/${ht.length} | ${m(bt)} | ${m(ht)} | ${tk(bt)} | ${tk(ht)} |`)
  }
}

// Fix activity in the head traces: runs where each signal fired at least once.
const signals: Record<string, (e: Record<string, unknown>) => boolean> = {
  "text-call recovered (tool_call_extracted pass, source=text)": (e) => e["kind"] === "guard-fired" && e["guard"] === "tool_call_extracted" && e["outcome"] === "pass" && (e["metadata"] as Record<string, unknown> | undefined)?.["source"] === "text",
  "text-call unresolved (tool_call_extracted warn)": (e) => e["kind"] === "guard-fired" && e["guard"] === "tool_call_extracted" && e["outcome"] !== "pass",
  "guard:repetition_guard:redirect": (e) => e["kind"] === "guard-fired" && e["guard"] === "repetition_guard" && e["outcome"] === "redirect",
  "guard:repetition_guard (any non-pass)": (e) => e["kind"] === "guard-fired" && e["guard"] === "repetition_guard" && e["outcome"] !== "pass",
  "guard:exit_gate:block": (e) => e["kind"] === "guard-fired" && e["guard"] === "exit_gate" && e["outcome"] === "block",
  "guard:side_effect_guard (any non-pass)": (e) => e["kind"] === "guard-fired" && e["guard"] === "side_effect_guard" && e["outcome"] !== "pass",
}
for (const [label, cells] of [["v0.19-final", paired], ["head", head]] as const) {
  console.log(`\n### fix activity, ${label} (runs with >=1 firing / runs with a trace)`)
  for (const tier of [...new Set(head.map((c) => c.tier))]) {
    const counts: Record<string, number> = {}
    let traced = 0
    for (const c of cells.filter((x) => x.tier === tier)) {
      if (!c.traceFile || !existsSync(c.traceFile)) continue
      traced++
      const t = await loadTrace(c.traceFile)
      for (const [k, f] of Object.entries(signals)) if (t.events.some((e) => f(e as unknown as Record<string, unknown>))) counts[k] = (counts[k] ?? 0) + 1
    }
    console.log(`${tier} (traced ${traced}): ${Object.entries(signals).map(([k]) => `${k}=${counts[k] ?? 0}`).join("; ")}`)
  }
}
