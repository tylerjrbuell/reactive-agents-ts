// Per-task solved, mean graded accuracy, end status and billed tokens per cell, before vs after, one tier.
// Timed-out cells' tokens are recovered from their traces (same rule as verdict.ts). Zero tokens.
//
//   bun .../scripts/per-task.ts <tier> <before.json> <after.json>
import { readFileSync } from "node:fs"
import { tracedTokensOf } from "../../../../../packages/benchmarks/src/h3/report.ts"

interface Cell { readonly tier: string; readonly taskId: string; readonly solved: boolean; readonly accuracy: number | null; readonly endStatus?: string | null; readonly billedTokens?: number | null; readonly tokens?: number; readonly traceFile?: string | null }
const [tier, bp, ap] = process.argv.slice(2) as [string, string, string]
const load = (p: string): Cell[] => (JSON.parse(readFileSync(p, "utf8")) as { cells: Cell[] }).cells.filter((c) => c.tier === tier)
const tok = (c: Cell): number => { const own = c.billedTokens ?? c.tokens ?? 0; return own > 0 ? own : (tracedTokensOf(c.traceFile ?? null)?.billed ?? 0) }
const b = load(bp), a = load(ap)
const acc = (xs: Cell[]): string => { const v = xs.filter((c) => c.accuracy !== null).map((c) => c.accuracy as number); return v.length ? (v.reduce((x, y) => x + y, 0) / v.length).toFixed(2) : "-" }
const st = (xs: Cell[]): string => xs.filter((c) => c.endStatus === "success").length + "/" + xs.length
const tk = (xs: Cell[]): number => Math.round(xs.reduce((s, c) => s + tok(c), 0) / Math.max(1, xs.length))
console.log(`| task | solved before | solved after | mean acc before | mean acc after | status success before | after | tok/cell before | after |\n|---|---|---|---|---|---|---|---|---|`)
for (const t of [...new Set(a.map((c) => c.taskId))]) {
  const bt = b.filter((c) => c.taskId === t), at = a.filter((c) => c.taskId === t)
  console.log(`| ${t} | ${bt.filter((c) => c.solved).length}/${bt.length} | ${at.filter((c) => c.solved).length}/${at.length} | ${acc(bt)} | ${acc(at)} | ${st(bt)} | ${st(at)} | ${tk(bt)} | ${tk(at)} |`)
}
