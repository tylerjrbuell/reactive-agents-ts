// File: src/gate/adaptive-cli.ts — CLI for the adaptive lift gate (`adaptive.ts`).
//
//   bun run packages/benchmarks/src/gate/adaptive-cli.ts \
//     --baseline <off.json,...> --candidate <on.json,...> --mechanism <activity key or fragment> \
//     [--pairs <fork pairs.json>] [--lenient-forks] [--min-fork-harms 2] [--reviewed-harm <cellId,...>] \
//     [--decode-noise-rate 0] [--min-efficiency-gain-pct 10] \
//     [--all-tasks] [--json] [--ledger <path> --weakness "<text>" --hypothesis "<text>"]
//
// Legacy and pilot tasks (`h3/task-sets.ts`) are dropped from both arms unless
// `--all-tasks`. An arm not run on a held-out seed base (>= 8000) is named on
// stderr: the predicate under test should not have been designed on it.
//
// Both arms are H3 results files (`h3/run-h3.ts`), mechanism off and on. Cell
// activity and, for results recorded before 2026-12-02, model calls and model
// wall time are read from each cell's trace (zero tokens). Exit 0 only on
// `default-on-adaptive`.
import { readFileSync } from "node:fs"
import { loadLedger, recordGateOutcome, saveLedger } from "../ledger.js"
import { activityFromTraces, withRecoveredTokens } from "../h3/verdict.js"
import { readH3Results } from "../h3/results-paths.js"
import { warnMixedSha } from "../bench-checkout.js"
import { traceFactsOf, type H3Cell } from "../h3/run-h3.js"
import { HELD_OUT_SEED_BASE, isHeldOutSeedBase, liftCells } from "../h3/task-sets.js"
import { DEFAULT_ADAPTIVE_POLICY, evaluateAdaptiveGate, parseForkPairs, type AdaptiveGatePolicy } from "./adaptive.js"

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

/** Fill `modelCalls` / `modelWallMs` from the trace when the results file predates them. */
export function withModelFacts(cells: readonly H3Cell[], facts: (file: string | null) => { modelCalls: number | null; modelWallMs: number | null } = traceFactsOf): H3Cell[] {
  return cells.map((c) => {
    if (c.modelCalls !== undefined && c.modelWallMs !== undefined) return c
    const f = facts(c.traceFile)
    return { ...c, modelCalls: c.modelCalls ?? f.modelCalls, modelWallMs: c.modelWallMs ?? f.modelWallMs }
  })
}

/**
 * Cells of one arm's results files: legacy and pilot tasks dropped unless
 * `--all-tasks` (task-sets.ts), and a warning when a file was not run on a
 * held-out seed base (design evidence, not gating evidence).
 */
const cellsOf = (files: string, arm: string): H3Cell[] => {
  const results = files
    .split(",")
    .filter((f) => f.length > 0)
    .map((f) => ({ f, r: readH3Results(f) }))
  for (const { f, r } of results) {
    if (!isHeldOutSeedBase(r.seedBase)) {
      console.error(`[adaptive-gate] ${arm} ${f}: seed base ${r.seedBase ?? "none"} is not held-out (>= ${HELD_OUT_SEED_BASE}); predicates are gated on held-out seeds (task-sets.ts)`)
    }
  }
  const all = results.flatMap(({ r }) => r.cells)
  const { kept, dropped } = process.argv.includes("--all-tasks") ? { kept: all, dropped: [] } : liftCells(all)
  if (dropped.length > 0) console.error(`[adaptive-gate] ${arm}: outside the lift math (legacy/pilot), not read: ${dropped.join(", ")}; --all-tasks reads them`)
  return withModelFacts(withRecoveredTokens(kept))
}

const num = (name: string, def: number): number => {
  const v = arg(name)
  return v !== undefined && Number.isFinite(Number(v)) ? Number(v) : def
}

if (import.meta.main) {
  const baselineArg = arg("baseline")
  const candidateArg = arg("candidate")
  const mechanism = arg("mechanism")
  if (!baselineArg || !candidateArg || !mechanism) {
    console.error(
      "usage: --baseline <off.json,...> --candidate <on.json,...> --mechanism <key> [--pairs <pairs.json>] [--lenient-forks] [--min-fork-harms 2] [--reviewed-harm <cellId,...>] [--decode-noise-rate 0] [--min-efficiency-gain-pct 10] [--all-tasks] [--json] [--ledger <path> --weakness <t> --hypothesis <t>]",
    )
    process.exit(2)
  }
  // Cells from more than one commit: name them and say whether the behavior code differs.
  warnMixedSha([...baselineArg.split(","), ...candidateArg.split(",")], "adaptive-gate", readH3Results)
  const baseline = cellsOf(baselineArg, "baseline")
  const candidate = cellsOf(candidateArg, "candidate")
  const activity = await activityFromTraces([...baseline, ...candidate])
  const pairsFile = arg("pairs")
  const parsed = pairsFile ? parseForkPairs(JSON.parse(readFileSync(pairsFile, "utf8"))) : { pairs: [], dropped: 0 }
  if (parsed.dropped > 0) console.error(`[adaptive-gate] ${parsed.dropped} malformed fork pair(s) in ${pairsFile} were not read`)
  const policy: AdaptiveGatePolicy = {
    ...DEFAULT_ADAPTIVE_POLICY,
    decodeNoiseRate: num("decode-noise-rate", DEFAULT_ADAPTIVE_POLICY.decodeNoiseRate),
    minEfficiencyGainPct: num("min-efficiency-gain-pct", DEFAULT_ADAPTIVE_POLICY.minEfficiencyGainPct),
    minForkHarms: num("min-fork-harms", DEFAULT_ADAPTIVE_POLICY.minForkHarms),
    forkPairs: process.argv.includes("--lenient-forks") ? "lenient" : "strict",
  }
  const v = evaluateAdaptiveGate(
    {
      baseline,
      candidate,
      mechanism,
      activityOf: (c) => activity.get(c) ?? new Set<string>(),
      forkPairs: parsed.pairs,
      reviewedHarmCells: (arg("reviewed-harm") ?? "").split(",").filter((c) => c.length > 0),
    },
    policy,
  )
  console.log(process.argv.includes("--json") ? JSON.stringify(v, null, 2) : v.rationale)

  const ledgerPath = arg("ledger")
  if (ledgerPath) {
    const ledger = await loadLedger(ledgerPath)
    const updated = recordGateOutcome(ledger, {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      weakness: arg("weakness") ?? mechanism,
      hypothesis: arg("hypothesis") ?? "(not given)",
      metric: "accuracy",
      verdict: v,
    })
    await saveLedger(ledgerPath, updated)
    console.error(`[adaptive-gate] recorded to ${ledgerPath} (${updated.entries.length} entries)`)
  }
  process.exit(v.decision === "default-on-adaptive" ? 0 : 1)
}
