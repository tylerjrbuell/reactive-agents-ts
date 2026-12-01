// File: src/spikes/v020-local-proof-summary.ts
//
// Tables for the v0.20 local-model proof report, from the results JSON written by
// v020-local-proof.ts. Applies the pre-registered decision rule mechanically.
//
//   bun run src/spikes/v020-local-proof-summary.ts <results.json>
import { readFileSync } from "node:fs"
import { intervalsDisjoint, wilson } from "../h3/stats.js"
import type { ProofCell, ProofResults } from "./v020-local-proof.js"

const RA = "ra-default"
const BASE = "plain-loop"

const pct = (x: number): string => `${Math.round(x * 100)}%`
const ci = (s: number, n: number): string => {
  const w = wilson(s, n)
  return `[${pct(w.lo)}, ${pct(w.hi)}]`
}
const median = (xs: readonly number[]): number => {
  if (xs.length === 0) return NaN
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}
const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN)
const tok = (c: ProofCell): number => c.billedTokens ?? c.tokens

interface Agg { readonly pass: number; readonly n: number; readonly acc: number; readonly tokMean: number; readonly tokMed: number; readonly wallMed: number; readonly errors: number }
function agg(cells: readonly ProofCell[]): Agg {
  return {
    pass: cells.filter((c) => c.solved).length,
    n: cells.length,
    acc: mean(cells.map((c) => c.accuracy ?? 0)),
    tokMean: mean(cells.map(tok)),
    tokMed: median(cells.map(tok)),
    wallMed: median(cells.map((c) => c.durationMs / 1000)),
    errors: cells.filter((c) => c.status !== "pass").length,
  }
}

const file = process.argv[2]
if (!file) {
  console.error("usage: v020-local-proof-summary.ts <results.json>")
  process.exit(2)
}
const r = JSON.parse(readFileSync(file, "utf8")) as ProofResults
const cells = r.cells
const tiers = [...new Set(cells.map((c) => c.tier))]
const tasks = [...new Set(cells.map((c) => c.taskId))]
const sel = (f: (c: ProofCell) => boolean): ProofCell[] => cells.filter(f)

console.log(`gitSha ${r.gitSha} · cells ${cells.length} · preflight ${r.preflight.map((p) => (p.ok ? "ok" : "contended")).join(",")}\n`)
console.log("| Model | Task | Arm | Pass / n | Wilson 95% | Mean accuracy | Median billed tok | Median wall s | Non-pass status |")
console.log("|---|---|---|---|---|---|---|---|---|")
for (const t of tiers)
  for (const k of tasks)
    for (const arm of [RA, BASE]) {
      const a = agg(sel((c) => c.tier === t && c.taskId === k && c.arm === arm))
      console.log(`| ${t} | ${k} | ${arm} | ${a.pass}/${a.n} | ${ci(a.pass, a.n)} | ${a.acc.toFixed(2)} | ${Math.round(a.tokMed)} | ${a.wallMed.toFixed(0)} | ${a.errors} |`)
    }

console.log("\n| Scope | Arm | Pass / n | Wilson 95% | Mean billed tok | Median wall s |")
console.log("|---|---|---|---|---|---|")
const scopes: Array<[string, (c: ProofCell) => boolean]> = [...tiers.map((t): [string, (c: ProofCell) => boolean] => [t, (c) => c.tier === t]), ["pooled", () => true]]
const verdictInputs: Record<string, { ra: Agg; base: Agg }> = {}
for (const [name, f] of scopes) {
  const ra = agg(sel((c) => f(c) && c.arm === RA))
  const base = agg(sel((c) => f(c) && c.arm === BASE))
  verdictInputs[name] = { ra, base }
  for (const [arm, a] of [[RA, ra], [BASE, base]] as const)
    console.log(`| ${name} | ${arm} | ${a.pass}/${a.n} | ${ci(a.pass, a.n)} | ${Math.round(a.tokMean)} | ${a.wallMed.toFixed(0)} |`)
}

const p = verdictInputs["pooled"]!
const wRa = wilson(p.ra.pass, p.ra.n)
const wBase = wilson(p.base.pass, p.base.n)
const rate = (a: Agg): number => (a.n ? a.pass / a.n : 0)
const disjoint = intervalsDisjoint(wRa, wBase)
const raAtLeastEachModel = tiers.every((t) => rate(verdictInputs[t]!.ra) >= rate(verdictInputs[t]!.base))
const verdict = disjoint && rate(p.ra) > rate(p.base) && raAtLeastEachModel
  ? "LIFT (rule 2 met)"
  : disjoint && rate(p.base) > rate(p.ra)
    ? "REGRESSION (rule 3)"
    : "NO CLAIM OF DIFFERENCE (rule 4)"
console.log(`\nDecision: ${verdict}. pooled RA ${p.ra.pass}/${p.ra.n} ${ci(p.ra.pass, p.ra.n)} vs plain ${p.base.pass}/${p.base.n} ${ci(p.base.pass, p.base.n)}; disjoint=${disjoint}; RA>=base on each model=${raAtLeastEachModel}`)
console.log(`Cost ratio RA/plain: mean billed tokens x${(p.ra.tokMean / p.base.tokMean).toFixed(2)}, median wall x${(p.ra.wallMed / p.base.wallMed).toFixed(2)}`)
// Per-cell contention flags (cells recorded since 2026-12-01). Sensitivity is descriptive:
// the decision above always uses every cell.
const flagged = sel((c) => c.preflightOk === false)
if (cells.some((c) => c.preflightOk !== undefined)) {
  console.log(`\nPer-cell preflight: ${flagged.length}/${cells.length} cells contended (${RA} ${flagged.filter((c) => c.arm === RA).length}, ${BASE} ${flagged.filter((c) => c.arm === BASE).length})`)
  for (const c of flagged) console.log(`  - ${c.cellId}: ${(c.preflightFindings ?? []).join("; ")}`)
  const clean = (arm: string): Agg => agg(sel((c) => c.arm === arm && c.preflightOk !== false))
  const cr = clean(RA)
  const cb = clean(BASE)
  console.log(`Sensitivity, uncontended cells only: ${RA} ${cr.pass}/${cr.n} ${ci(cr.pass, cr.n)} vs ${BASE} ${cb.pass}/${cb.n} ${ci(cb.pass, cb.n)}; disjoint=${intervalsDisjoint(wilson(cr.pass, cr.n), wilson(cb.pass, cb.n))}`)
}
const surfaces = (arm: string): string => [...new Set(sel((c) => c.arm === arm).map((c) => `${c.taskId}: ${c.toolSurface.join(", ") || "(none recorded)"}`))].sort().join("; ")
console.log(`\nVisible tools ${RA}: ${surfaces(RA)}`)
console.log(`Visible tools ${BASE}: ${surfaces(BASE)}`)
