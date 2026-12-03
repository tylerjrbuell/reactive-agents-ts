// Scratch wrapper (not repo code): run-h3 with two extra Ollama tiers registered.
// H3_TIERS is a plain exported Record; this adds gemma4:e4b and qwen3:14b in-process
// (both are in STATIC_CAPABILITIES at this HEAD, so no capability-preflight override
// is needed), then calls the unmodified runH3 with the same args, --seed included.
//   bun run-h3-extra.ts --out <abs> --trace-root <abs> --tier <t> --k 3 --seed 3000 ...
import { H3_TIERS, runH3 } from "../../../../../packages/benchmarks/src/h3/run-h3.ts"
import { parseSeedArg } from "../../../../../packages/benchmarks/src/seed.ts"

for (const m of ["gemma4:e4b", "qwen3:14b"]) H3_TIERS[m] = { id: m, provider: "ollama", model: m, contextTier: "local" }

const arg = (n: string, d?: string): string | undefined => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d }
const k = Number(arg("k", "3"))
const seedArg = parseSeedArg(arg("seed"), k)
if (!seedArg.ok) { console.error(seedArg.error); process.exit(2) }
const r = await runH3({
  out: arg("out")!, traceRoot: arg("trace-root")!, tiers: arg("tier")!.split(","), k,
  ...(seedArg.seed !== undefined ? { seed: seedArg.seed } : {}),
  budgetSec: Number(arg("budget-sec", "560")), cellTimeoutSec: Number(arg("cell-timeout-sec", "180")),
  ...(arg("start-margin-sec") ? { startMarginSec: Number(arg("start-margin-sec")) } : {}),
  ...(arg("task") ? { taskFilter: arg("task")!.split(",") } : {}),
})
if (r.error) { console.error(r.error); process.exit(2) }
console.error(`[h3] ran=${r.ran} remaining=${r.remaining}`)
process.exit(0)
