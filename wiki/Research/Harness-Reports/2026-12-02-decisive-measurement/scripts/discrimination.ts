// M3: which H3 tasks discriminate per tier, and how much a paired seeded design
// can resolve. Zero tokens: reads committed H3 results files only.
//
//   bun run <this>            (inputs are listed in SOURCES below)
//
// Output 1: per tier and task, solved/n, solve rate, mean graded accuracy, and a
//   band: floor (< 20% solved), discriminating (20-80%), saturated (> 80%).
// Output 2: per tier, the outcome discordance an UNPAIRED rerun shows by chance
//   (mean over tasks of 2p(1-p)), against the seeded A/A and seeded A/B pairs.
// Output 3: minimum detectable effect (MDE) per tier and k, for (a) unpaired
//   runs, (b) seeded pairs at the observed noise discordance, (c) one-sided
//   sign-test floor (every effect pair moves the same way, no noise pairs).
import { readFileSync } from "node:fs"

interface Cell { readonly tier: string; readonly taskId: string; readonly run: number; readonly solved: boolean; readonly accuracy: number | null; readonly seed?: number; readonly error?: string }
const H = "wiki/Research/Harness-Reports"
const A = "wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/results"
// v0.20-era default-path files only (same 12 tasks, scorer v3, default arm). The
// act-or-answer `on` arm is a different harness and is used only for pairing.
const SOURCES: readonly string[] = [
  `${H}/2026-12-02-h3-release-head/results-main.json`,
  `${H}/2026-12-02-h3-release-head/results-qwen3-14b.json`,
  `${H}/2026-12-02-h3-v020-head/results-v020-head.json`,
  `${A}/off-cogito-8b.json`,
  `${A}/off-gemma4-e4b.json`,
  `${A}/off-qwen3-14b.json`,
  `${H}/2026-11-19-strategy-substrate-wave-h3/base-gemini-2-5-flash.json`,
  `${H}/2026-11-19-strategy-substrate-wave-h3/cand-gemini-2-5-flash.json`,
]
const PAIRS: readonly (readonly [string, string])[] = [
  [`${A}/off-cogito-8b.json`, `${A}/on-cogito-8b.json`],
  [`${A}/off-gemma4-e4b.json`, `${A}/on-gemma4-e4b.json`],
  [`${A}/off-qwen3-14b.json`, `${A}/on-qwen3-14b.json`],
  [`${H}/2026-12-02-h3-v020-head/aa/aa-A.json`, `${H}/2026-12-02-h3-v020-head/aa/aa-B.json`],
]
const measured = (c: Cell): boolean => c.accuracy !== null && c.error === undefined
const cellsOf = (f: string): Cell[] => (JSON.parse(readFileSync(f, "utf8")) as { cells: Cell[] }).cells.filter(measured)

const all = SOURCES.flatMap(cellsOf)
const tiers = [...new Set(all.map((c) => c.tier))]
const tasks = [...new Set(all.map((c) => c.taskId))].sort()
const band = (p: number): string => (p < 0.2 ? "floor" : p > 0.8 ? "saturated" : "DISCRIMINATING")

console.log("## Per tier and task (solved/n, rate, mean accuracy, band)\n")
console.log(`| task | ${tiers.join(" | ")} |`)
console.log(`|---|${tiers.map(() => "---").join("|")}|`)
const noise: Record<string, number> = {}
const discCount: Record<string, number> = {}
for (const t of tasks) {
  const row = tiers.map((tier) => {
    const cs = all.filter((c) => c.tier === tier && c.taskId === t)
    if (cs.length === 0) return "-"
    const s = cs.filter((c) => c.solved).length
    const p = s / cs.length
    const acc = cs.reduce((a, c) => a + (c.accuracy ?? 0), 0) / cs.length
    noise[tier] = (noise[tier] ?? 0) + 2 * p * (1 - p)
    if (band(p) === "DISCRIMINATING") discCount[tier] = (discCount[tier] ?? 0) + 1
    return `${s}/${cs.length} ${(p * 100).toFixed(0)}% acc ${acc.toFixed(2)} ${band(p)}`
  })
  console.log(`| ${t} | ${row.join(" | ")} |`)
}
console.log("\n## Discriminating task count and unpaired chance discordance per tier\n")
for (const tier of tiers) {
  const n = tasks.filter((t) => all.some((c) => c.tier === tier && c.taskId === t)).length
  console.log(`- ${tier}: ${discCount[tier] ?? 0} of ${n} tasks discriminate; unpaired discordance ${((noise[tier] ?? 0) / n).toFixed(3)} per pair`)
}

console.log("\n## Seeded pairs: outcome discordance (solved or accuracy differ)\n")
const pairDisc: Record<string, { n: number; solvedDiff: number; accDiff: number; nonRw9: number; nonRw9SolvedDiff: number }> = {}
for (const [a, b] of PAIRS) {
  const B = new Map(cellsOf(b).map((c) => [`${c.tier}|${c.taskId}|${c.run}`, c]))
  for (const c of cellsOf(a)) {
    const d = B.get(`${c.tier}|${c.taskId}|${c.run}`)
    if (!d) continue
    const label = `${c.tier} ${a.includes("/aa/") ? "A/A" : "act-or-answer A/B"}`
    const r = (pairDisc[label] ??= { n: 0, solvedDiff: 0, accDiff: 0, nonRw9: 0, nonRw9SolvedDiff: 0 })
    r.n++
    if (c.solved !== d.solved) r.solvedDiff++
    if (c.accuracy !== d.accuracy) r.accDiff++
    if (c.taskId !== "rw-9") {
      r.nonRw9++
      if (c.solved !== d.solved) r.nonRw9SolvedDiff++
    }
  }
}
for (const [k, r] of Object.entries(pairDisc))
  console.log(`- ${k}: ${r.n} pairs, solved differs ${r.solvedDiff} (${((r.solvedDiff / r.n) * 100).toFixed(1)}%), accuracy differs ${r.accDiff}; excluding rw-9: ${r.nonRw9SolvedDiff}/${r.nonRw9}`)

// MDE for a paired binary design (McNemar, normal approximation), alpha 0.05 two-sided,
// power 0.8: delta = (z_a + z_b) * sqrt(d / N), with d = noise discordance + delta
// (effect pairs are discordant). Solved by fixed-point iteration.
const Z = 1.96 + 0.8416
const mde = (d0: number, N: number): number => {
  let delta = 0.1
  for (let i = 0; i < 50; i++) delta = Z * Math.sqrt((d0 + delta) / N)
  return delta
}
// Exact one-sided-direction floor: b effect pairs, 0 noise pairs, two-sided sign test p < 0.05 needs b >= 6.
const signFloor = (N: number): number => 6 / N
console.log("\n## MDE (pp of solve rate), 12 tasks, alpha 0.05 two-sided, power 0.8\n")
console.log("| tier | k | N pairs | unpaired d0 | MDE unpaired | MDE seeded (d0=observed A/A) | sign-test floor (d0=0) |")
console.log("|---|---|---|---|---|---|---|")
// Seeded noise discordance: 0 where the A/A check found identical pairs (qwen3:4b,
// cogito:8b) or the seeded A/B found no outcome difference (gemma4:e4b, 0/36);
// qwen3:14b decodes non-deterministically under a seed, so its seeded A/B outcome
// discordance (2/37, mechanism included) is the upper bound used.
const aaNoise: Record<string, number> = { "qwen3:4b": 0, "cogito:8b": 0, "qwen3:14b": 2 / 37, "gemma4:e4b": 0, "gemini-2.5-flash": NaN }
for (const tier of tiers) {
  const n = tasks.filter((t) => all.some((c) => c.tier === tier && c.taskId === t)).length
  const d0 = (noise[tier] ?? 0) / n
  for (const k of [3, 5, 10]) {
    const N = n * k
    const seeded = aaNoise[tier]
    console.log(`| ${tier} | ${k} | ${N} | ${d0.toFixed(3)} | ${(mde(d0, N) * 100).toFixed(1)} | ${seeded === undefined || Number.isNaN(seeded) ? "unmeasured" : (mde(seeded, N) * 100).toFixed(1)} | ${(signFloor(N) * 100).toFixed(1)} |`)
  }
}
