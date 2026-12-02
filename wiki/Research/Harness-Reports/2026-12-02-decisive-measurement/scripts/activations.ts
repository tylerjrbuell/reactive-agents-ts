// Survey mechanism activations in an H3 results file: for each run and each
// activity key, the first event that produced it, its iteration, and how many
// model calls (llm-exchange events) the run made before it. The model-call
// count is the fork point for a prefix-replay counterfactual.
//
//   bun run <this> <results.json> [key-fragment]
import { readFileSync } from "node:fs"
import { loadTrace, type TraceEvent } from "@reactive-agents/trace"

interface Cell { readonly tier: string; readonly taskId: string; readonly run: number; readonly solved: boolean; readonly traceFile: string | null }

const keyOf = (e: TraceEvent): string | null => {
  if (e.kind === "guard-fired") {
    if (e.outcome !== "pass") return `guard:${e.guard}:${e.outcome}`
    const chosen = e.metadata?.["chosen"]
    const cause = e.metadata?.["cause"]
    if (typeof cause === "string" && cause.length > 0) return `guard:${e.guard}:pass@${cause}`
    if (typeof chosen === "string" && chosen !== "model-final" && chosen !== "none") return `guard:${e.guard}:pass@${chosen}`
    return null
  }
  if (e.kind === "intervention-dispatched") return `decision:${e.decisionType}:${e.patchKind}`
  if (e.kind === "decision-evaluated" && /untried route/i.test(e.reason)) return `decision:${e.decisionType}@untried-route`
  return null
}

const [file, frag] = process.argv.slice(2)
if (!file) {
  console.error("usage: activations.ts <results.json> [key-fragment]")
  process.exit(2)
}
const cells = (JSON.parse(readFileSync(file, "utf8")) as { cells: Cell[] }).cells
const rows: string[] = []
const counts = new Map<string, { runs: number; solved: number }>()
for (const c of cells) {
  if (!c.traceFile) continue
  const t = await loadTrace(c.traceFile).catch(() => null)
  if (!t) continue
  let calls = 0
  const first = new Map<string, { iter: number; calls: number }>()
  for (const e of t.events) {
    if (e.kind === "llm-exchange") calls++
    const k = keyOf(e)
    if (k && !first.has(k)) first.set(k, { iter: e.iter, calls })
  }
  for (const [k, v] of first) {
    const cur = counts.get(k) ?? { runs: 0, solved: 0 }
    counts.set(k, { runs: cur.runs + 1, solved: cur.solved + (c.solved ? 1 : 0) })
    if (frag && k.includes(frag)) rows.push(`${c.tier}\t${c.taskId}\t${c.run}\t${c.solved}\t${k}\titer=${v.iter}\tcallsBefore=${v.calls}\ttotalCalls=${calls}\t${c.traceFile}`)
  }
}
if (frag) console.log(rows.join("\n"))
else for (const [k, v] of [...counts].sort((a, b) => b[1].runs - a[1].runs)) console.log(`${v.runs}\t${v.solved}\t${k}`)
