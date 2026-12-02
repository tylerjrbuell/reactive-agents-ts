// A/A seed reproducibility: pair two H3 results files recorded with the same
// --seed and compare, per (tier, task, run), the first model completion (first
// llm-exchange response: text + tool calls) and the cell outcome. The per-run
// temp workspace (`.bench-run-<pid>-<rand>`) is normalised out of the text.
//
//   bun .../scripts/aa-compare.ts <A.json> <B.json>
import { readFileSync } from "node:fs"
import { loadTrace } from "@reactive-agents/trace"

interface Cell { readonly cellId: string; readonly tier: string; readonly taskId: string; readonly run: number; readonly solved: boolean; readonly accuracy: number | null; readonly status: string; readonly iterations: number; readonly tokens: number; readonly traceFile?: string | null }
const load = (p: string): Cell[] => (JSON.parse(readFileSync(p, "utf8")) as { cells: Cell[] }).cells

const norm = (s: string): string => s.replace(/\/[^"'\s]*\.bench-run-[A-Za-z0-9_-]+/g, "<WS>")

async function firstCompletion(file: string | null | undefined): Promise<string | null> {
  if (!file) return null
  try {
    const t = await loadTrace(file)
    const e = t.events.find((x) => x.kind === "llm-exchange")
    if (!e || e.kind !== "llm-exchange") return null
    // Wall-clock fields differ run to run by nature; compare the decoded content only.
    const { durationMs: _d, ...rest } = ((e as { response?: Record<string, unknown> }).response ?? {}) as Record<string, unknown>
    return norm(JSON.stringify(rest))
  } catch {
    return null
  }
}

const [aPath, bPath] = process.argv.slice(2)
if (!aPath || !bPath) { console.error("usage: aa-compare.ts <A.json> <B.json>"); process.exit(2) }
const A = load(aPath), B = new Map(load(bPath).map((c) => [c.cellId, c]))
let pairs = 0, sameFirst = 0, sameOutcome = 0, sameAcc = 0, sameTokens = 0
const rows: string[] = []
const byRun = new Map<string, string[]>()
for (const a of A) {
  const b = B.get(a.cellId)
  if (!b) continue
  pairs++
  const fa = await firstCompletion(a.traceFile), fb = await firstCompletion(b.traceFile)
  const sf = fa !== null && fa === fb
  if (sf) sameFirst++
  if (a.solved === b.solved) sameOutcome++
  if (a.accuracy === b.accuracy) sameAcc++
  if (a.tokens === b.tokens) sameTokens++
  rows.push(`| ${a.tier} | ${a.taskId} | ${a.run} | ${sf ? "yes" : "no"} | ${a.solved}/${b.solved} | ${a.accuracy ?? "-"}/${b.accuracy ?? "-"} | ${a.iterations}/${b.iterations} | ${a.tokens}/${b.tokens} |`)
  const k = `${a.tier}|${a.taskId}`
  byRun.set(k, [...(byRun.get(k) ?? []), fa ?? "null"])
}
// Runs 0 and 1 of the same arm use seeds base+0 and base+1: they should differ.
let runPairs = 0, runDiffer = 0
for (const [, xs] of byRun) if (xs.length >= 2) { runPairs++; if (xs[0] !== xs[1]) runDiffer++ }
console.log(`pairs ${pairs}; identical first completion ${sameFirst}/${pairs}; identical solved ${sameOutcome}/${pairs}; identical accuracy ${sameAcc}/${pairs}; identical tokens ${sameTokens}/${pairs}`)
console.log(`arm A run0 vs run1 first completion differs: ${runDiffer}/${runPairs} (tier, task) groups`)
console.log("| tier | task | run | same first completion | solved A/B | acc A/B | iters A/B | tokens A/B |\n|---|---|---|---|---|---|---|---|")
console.log(rows.join("\n"))
