// Per-task mean billed tokens per cell and solved counts, before vs after, with
// timed-out cells' tokens recovered from their traces (same rule as verdict.ts).
// Separates "solved more of the expensive tasks" from "each task got dearer".
//
//   bun .../scripts/task-tokens.ts <before.json> <after.json>
import { readFileSync } from "node:fs"
import { tracedTokensOf } from "../../../../../packages/benchmarks/src/h3/report.ts"

interface Cell { readonly taskId: string; readonly solved: boolean; readonly tokens?: number; readonly billedTokens?: number | null; readonly traceFile?: string | null }
const load = (p: string): Cell[] => (JSON.parse(readFileSync(p, "utf8")) as { cells: Cell[] }).cells
const tok = (c: Cell): number => {
  const own = c.billedTokens ?? c.tokens ?? 0
  return own > 0 ? own : (tracedTokensOf(c.traceFile ?? null)?.billed ?? 0)
}
const [bp, ap] = process.argv.slice(2) as [string, string]
const b = load(bp), a = load(ap)
console.log("| task | before solved | after solved | before tok/cell | after tok/cell | change |\n|---|---|---|---|---|---|")
let sb = 0, sa = 0
for (const t of [...new Set(a.map((c) => c.taskId))]) {
  const bt = b.filter((c) => c.taskId === t), at = a.filter((c) => c.taskId === t)
  const mb = bt.reduce((x, c) => x + tok(c), 0) / bt.length, ma = at.reduce((x, c) => x + tok(c), 0) / at.length
  sb += mb; sa += ma
  console.log(`| ${t} | ${bt.filter((c) => c.solved).length}/${bt.length} | ${at.filter((c) => c.solved).length}/${at.length} | ${Math.round(mb)} | ${Math.round(ma)} | ${mb > 0 ? `${(((ma - mb) / mb) * 100).toFixed(0)}%` : "-"} |`)
}
console.log(`task-weighted mean tok/cell: ${Math.round(sb / 12)} -> ${Math.round(sa / 12)} (${(((sa - sb) / sb) * 100).toFixed(1)}%)`)
