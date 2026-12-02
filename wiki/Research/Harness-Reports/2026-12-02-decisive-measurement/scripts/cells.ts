// Print `<cellId>\t<recorded complete/stream calls>` for every traced cell of an
// H3 results file, optionally filtered by tier. Feeds the full-prefix replay
// fidelity sweep (`replay-all.sh`).
//
//   bun run <this> <results.json> [tier]
import { readH3Results } from "../../../../../packages/benchmarks/src/h3/results-paths.js"
import { recordedCalls } from "../../../../../packages/benchmarks/src/fork/prefix-replay-llm.js"
import { loadTrace } from "@reactive-agents/trace"

const [file, tier] = process.argv.slice(2)
if (!file) {
  console.error("usage: cells.ts <results.json> [tier]")
  process.exit(2)
}
for (const c of readH3Results(file).cells) {
  if (!c.traceFile || (tier && c.tier !== tier)) continue
  const t = await loadTrace(c.traceFile).catch(() => null)
  if (t) console.log(`${c.cellId}\t${recordedCalls(t.events).length}`)
}
