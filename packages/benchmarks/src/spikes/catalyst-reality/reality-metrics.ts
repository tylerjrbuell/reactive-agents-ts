// File: src/spikes/catalyst-reality/reality-metrics.ts
//
// Headline numbers for a set of catalyst-reality cells. Every ratio is `null` when its
// denominator is absent: a missing figure is never reported as 0.
import type { TraceEvent } from "@reactive-agents/trace"
import { computeBtps } from "../../h3/stats.js"

export interface CellFacts {
  readonly solved: boolean
  readonly billedTokens: number | null
  readonly tokens: number
  readonly durationMs: number
}

export interface PrefixStability {
  readonly exchanges: number
  /** Share of exchanges (with a hash, after the first of a run) whose `promptPrefixHash` equals the previous one. */
  readonly stableShare: number | null
}

/**
 * `promptPrefixHash` stability, NOT provider cache hits: it says the cacheable prefix did not
 * change between calls of a run, so a provider COULD serve it from cache.
 */
export function prefixStability(events: ReadonlyArray<TraceEvent>): PrefixStability {
  const byRun = new Map<string, string[]>()
  for (const e of events) {
    if (e.kind !== "llm-exchange" || e.promptPrefixHash === undefined) continue
    byRun.set(e.runId, [...(byRun.get(e.runId) ?? []), e.promptPrefixHash])
  }
  let pairs = 0
  let same = 0
  for (const hashes of byRun.values()) hashes.forEach((h, i) => { if (i > 0) { pairs++; if (h === hashes[i - 1]) same++ } })
  return { exchanges: [...byRun.values()].reduce((a, h) => a + h.length, 0), stableShare: pairs === 0 ? null : same / pairs }
}

/** Provider-reported cache hits: `Σ cacheReadTokensIn / Σ tokensIn` over exchanges that report the former. Null when none do. */
export function providerCacheHitRatio(events: ReadonlyArray<TraceEvent>): number | null {
  let read = 0
  let input = 0
  let seen = false
  for (const e of events) {
    if (e.kind !== "llm-exchange" || e.response.cacheReadTokensIn === undefined) continue
    seen = true
    read += e.response.cacheReadTokensIn
    input += e.response.tokensIn ?? 0
  }
  return seen && input > 0 ? read / input : null
}

/** Seconds per solve, as the H3 reports define it: total wall seconds over ALL cells / solved cells. Null at 0 solves. */
export function computeSps(cells: ReadonlyArray<CellFacts>): number | null {
  const solved = cells.filter((c) => c.solved).length
  if (solved === 0) return null
  return cells.reduce((a, c) => a + c.durationMs, 0) / 1000 / solved
}

/** `terminatedBy` of each root `run-completed`, counted. Missing = "none" (a run that never completed). */
export function terminatedByDistribution(events: ReadonlyArray<TraceEvent>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const e of events) {
    if (e.kind !== "run-completed" || (e.depth !== undefined && e.depth !== 0)) continue
    const k = e.terminatedBy ?? "none"
    out[k] = (out[k] ?? 0) + 1
  }
  return out
}

export interface RealitySummary {
  readonly cells: number
  readonly solveRate: number | null
  readonly btps: number | null
  readonly sps: number | null
  readonly prefixStability: PrefixStability
  readonly providerCacheHitRatio: number | null
  readonly terminatedBy: Record<string, number>
}

export function summarize(cells: ReadonlyArray<CellFacts>, events: ReadonlyArray<TraceEvent>): RealitySummary {
  return {
    cells: cells.length,
    solveRate: cells.length === 0 ? null : cells.filter((c) => c.solved).length / cells.length,
    btps: computeBtps(cells),
    sps: computeSps(cells),
    prefixStability: prefixStability(events),
    providerCacheHitRatio: providerCacheHitRatio(events),
    terminatedBy: terminatedByDistribution(events),
  }
}
