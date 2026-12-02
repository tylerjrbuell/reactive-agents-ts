// File: src/gate/adaptive.ts — the lift gate's adaptive mode (activation-aware, per tier).
//
// Decision 2026-12-02 (`wiki/Decisions/2026-12-02-adaptive-default-on.md`): a
// harness mechanism with an activation predicate on an observed failure class
// ships default-on when, on every tier where it activates, it does no accuracy
// harm and gives either lift or an efficiency gain. A tier where it never
// activates must be untouched (the run is identical to the mechanism being off),
// so that tier needs only its activation count, checked here for equivalence.
//
// The whole-run >=2-tier rule (`gate.ts`) still governs always-on mechanisms.
//
// Inputs are two H3 results arms (baseline = mechanism off, candidate = on), the
// mechanism's activity key (or a fragment of it, `@reactive-agents/trace`
// `mechanismActivity`), each cell's activity, and optional fork-replay pairs
// (`wiki/Research/Harness-Reports/2026-12-02-guard-fork-ablation/pairs.json`).
//
// Per tier:
//   INACTIVE (0 activations in the candidate arm and no fork pair): the arms
//     must be equivalent. Seeded pairs: the rate of pairs whose outcome differs
//     (solved or graded accuracy) must not exceed the known decode-noise rate
//     (Wilson lower bound <= rate; default 0, from the 2026-12-02 A/A seed check:
//     12/12 identical). Unseeded: the paired read resolves no difference.
//     A non-equivalent inactive tier is a LEAK: the mechanism changed runs it
//     says it did not act in. A leak blocks default-on.
//   ACTIVE: judged on the tasks where it activated (the whole tier as context).
//     harm: the paired read resolves a regression (95% band on the mean lift, or
//       a Holm-Fisher task collapse) on the activated tasks or the whole tier;
//       or at least `minForkHarms` (default 2) fork-replay harm pairs with a
//       95% Wilson interval that excludes 0.
//     review: fewer harm pairs than that (one, by default). Listed with the cell
//       and both outcomes; does not narrow the predicate, but blocks default-on
//       until a person accepts the cell (`reviewedHarmCells`, CLI `--reviewed-harm`).
//     win (and no harm): the paired read resolves a gain; or fork rescues
//       outnumber harms with an exact sign test p < alpha; or an efficiency gain
//       (model wall, model calls or billed tokens per solved task) of at least
//       `minEfficiencyGainPct`, confirmed by a run-paired sign test, with no
//       accuracy loss and no other efficiency metric significantly worse.
//   EVERY tier, run-status guard (the whole-run gate's rule, `status.ts`): the
//     candidate's rate of runs whose end status (`run-completed.status`)
//     contradicts the grade rose over the off arm, pooled or per task. Two
//     classes: a graded pass that ended non-success, a graded fail that ended
//     success (a false success). Harm on an active tier, a leak on an inactive one.
//
// Overall: any ACTIVE tier harms -> narrow-predicate (names the tier and cells);
// else no tier active -> inert (unless a leak: opt-in); else >= 1 ACTIVE tier
// wins, no leak and no unreviewed harm pair -> default-on-adaptive; else opt-in.
//
// Pure. No I/O. The CLI is `adaptive-cli.ts`.
import type { MechanismActivity } from "@reactive-agents/trace"
import { runsWithMechanism } from "@reactive-agents/trace"
import type { H3Cell } from "../h3/run-h3.js"
import { isMeasured } from "../h3/report.js"
import { pairedRead, taskKeyOf, type PairedTier } from "../h3/paired.js"
import { wilson } from "../h3/stats.js"
import { mcnemarExactP } from "./exact.js"
import { pooledStatusRegression, taskStatusRegresses, type PooledStatusRead, type StatusCounts, type StatusPolicy } from "./status.js"

/** Outcome of the adaptive gate. */
export type AdaptiveGateDecision = "default-on-adaptive" | "narrow-predicate" | "inert" | "opt-in"

/** Adaptive-gate thresholds. The run-status thresholds are the whole-run gate's ({@link StatusPolicy}). */
export interface AdaptiveGatePolicy extends StatusPolicy {
  /**
   * Fork harm pairs an active tier needs (with a Wilson interval excluding 0)
   * before fork harm narrows the predicate. Fewer harm pairs are review flags.
   */
  readonly minForkHarms: number
  /**
   * Known decode-noise rate on seeded pairs: the share of seeded A/A pairs whose
   * outcome differs. 0 from the 2026-12-02 A/A check (12/12 identical, local
   * tiers). Raise it for a provider that does not honour the seed.
   */
  readonly decodeNoiseRate: number
  /** Two-sided level for the sign tests (fork rescue vs harm, efficiency). */
  readonly alpha: number
  /** Smallest per-solved-task saving, percent, that counts as an efficiency gain. */
  readonly minEfficiencyGainPct: number
  /** Which fork pairs count: `strict` (ON control reproduced the recording) or `lenient` (same outcome, faithful prefix). */
  readonly forkPairs: "strict" | "lenient"
}

export const DEFAULT_ADAPTIVE_POLICY: AdaptiveGatePolicy = {
  minForkHarms: 2,
  decodeNoiseRate: 0,
  alpha: 0.05,
  minEfficiencyGainPct: 10,
  forkPairs: "strict",
}

/** One fork-replay pair (ON vs OFF from the activation point of one recorded run). */
export interface ForkPair {
  readonly cellId: string
  /** Tier, the `cellId` prefix before the first `|`. */
  readonly tier: string
  /** The activity key that marked the fork point. */
  readonly activation: string
  /** Mechanism name the pair was run for (e.g. `duplicate_guard`). */
  readonly mech: string
  readonly strict: boolean
  readonly lenient: boolean
  /** `rescue`: OFF was worse than ON (the mechanism helped). `harm`: OFF was better. */
  readonly verdict: "rescue" | "harm" | "neutral"
  /** Outcome of the mechanism-on / mechanism-off fork, when the file records it. */
  readonly on?: ForkOutcome
  readonly off?: ForkOutcome
}

/** Graded outcome of one fork arm. */
export interface ForkOutcome {
  readonly solved: boolean
  readonly accuracy: number | null
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null

const outcomeOf = (x: unknown): ForkOutcome | undefined =>
  isRecord(x) && typeof x["solved"] === "boolean"
    ? { solved: x["solved"], accuracy: typeof x["accuracy"] === "number" ? x["accuracy"] : null }
    : undefined

/**
 * Parse a fork-replay `pairs.json` (`{ pairs: [...] }` or a bare array). Entries
 * missing a required field are dropped; the count of dropped entries is returned
 * so a malformed file is never silently read as "no harm".
 */
export function parseForkPairs(json: unknown): { readonly pairs: readonly ForkPair[]; readonly dropped: number } {
  const raw: unknown = isRecord(json) && Array.isArray(json["pairs"]) ? json["pairs"] : json
  if (!Array.isArray(raw)) return { pairs: [], dropped: 0 }
  const pairs: ForkPair[] = []
  let dropped = 0
  for (const p of raw) {
    const v = isRecord(p) ? p["verdict"] : undefined
    if (
      !isRecord(p) ||
      typeof p["cellId"] !== "string" ||
      typeof p["activation"] !== "string" ||
      typeof p["mech"] !== "string" ||
      typeof p["strict"] !== "boolean" ||
      typeof p["lenient"] !== "boolean" ||
      (v !== "rescue" && v !== "harm" && v !== "neutral")
    ) {
      dropped++
      continue
    }
    const cellId = p["cellId"]
    const on = outcomeOf(p["on"])
    const off = outcomeOf(p["off"])
    pairs.push({
      ...(on ? { on } : {}),
      ...(off ? { off } : {}),
      cellId,
      tier: cellId.split("|")[0] ?? cellId,
      activation: p["activation"],
      mech: p["mech"],
      strict: p["strict"],
      lenient: p["lenient"],
      verdict: v,
    })
  }
  return { pairs, dropped }
}

/** Inputs to {@link evaluateAdaptiveGate}. */
export interface AdaptiveGateInput {
  /** Mechanism-off arm. */
  readonly baseline: readonly H3Cell[]
  /** Mechanism-on arm. */
  readonly candidate: readonly H3Cell[]
  /** Activity key, or a fragment of one, that marks an activation (e.g. `guard:stall_deliverable`). */
  readonly mechanism: string
  /** Activity of a cell, read from its trace (empty without one). */
  readonly activityOf: (c: H3Cell) => MechanismActivity
  /** Fork-replay pairs, any mechanism; only those matching {@link mechanism} are read. */
  readonly forkPairs?: readonly ForkPair[]
  /** Fork harm `cellId`s a person reviewed and accepted: their review flags no longer block default-on. */
  readonly reviewedHarmCells?: readonly string[]
  /** Label of the baseline / candidate arm for the ledger (default `off:<variant>` / `on:<variant>`). */
  readonly baselineLabel?: string
  readonly candidateLabel?: string
}

/** Efficiency metric read on the activated tasks of one tier. */
export type EfficiencyMetric = "model-wall-ms" | "model-calls" | "billed-tokens"

/** One efficiency metric, per solved task, with a run-paired sign test. */
export interface EfficiencyRead {
  readonly metric: EfficiencyMetric
  /** Sum of the metric over measured cells / solved cells; null when the arm solved none. */
  readonly baselinePerSolved: number | null
  readonly candidatePerSolved: number | null
  /** (1 - candidate / baseline) x 100; positive = candidate cheaper. Null when either side is null. */
  readonly gainPct: number | null
  /** Run pairs (same tier, task, run index) where the candidate was lower / higher. */
  readonly lower: number
  readonly higher: number
  /** Exact two-sided sign test on `lower` vs `higher`. */
  readonly p: number
  /** Cheaper by at least the policy floor, and the sign test agrees. */
  readonly gain: boolean
  /** Dearer by at least the policy floor, and the sign test agrees. */
  readonly loss: boolean
}

/** Per-activation effect from fork-replay pairs on one tier. */
export interface ForkRead {
  readonly n: number
  readonly rescue: number
  readonly harm: number
  readonly neutral: number
  readonly rescueCi: { readonly lo: number; readonly hi: number }
  readonly harmCi: { readonly lo: number; readonly hi: number }
  /** Exact two-sided sign test, rescue vs harm. */
  readonly signP: number
  readonly harmCells: readonly string[]
}

/**
 * A fork harm pair below the `minForkHarms` bar: not enough to narrow the
 * predicate, too much to promote unseen. Blocks default-on until reviewed.
 */
export interface ReviewFlag {
  readonly cellId: string
  readonly on?: ForkOutcome
  readonly off?: ForkOutcome
  /** A person accepted it (`reviewedHarmCells`). */
  readonly reviewed: boolean
}

/** Run-status classes that contradict the grade. */
export type StatusMismatch = "pass-ended-non-success" | "false-success"

/** One status-vs-grade class on one tier, read with the whole-run gate's rule. */
export interface StatusMismatchRead {
  readonly kind: StatusMismatch
  readonly baseline: StatusCounts
  readonly candidate: StatusCounts
  /** Undefined when an arm has no run with an end status. */
  readonly pooled?: PooledStatusRead
  /** Tasks the per-task read flagged. */
  readonly tasks: readonly string[]
  readonly regresses: boolean
}

/** Equivalence of the two arms on a tier where the mechanism never activated. */
export interface EquivalenceRead {
  readonly seeded: boolean
  /** Run pairs compared (seeded: same seed in both arms). */
  readonly pairs: number
  /** Seeded: pairs whose outcome differs, `task|run`. Unseeded: tasks the paired read resolved. */
  readonly differing: readonly string[]
  readonly equivalent: boolean
}

/** One tier's adaptive verdict. */
export interface AdaptiveTierVerdict {
  readonly tier: string
  readonly state: "inactive" | "active"
  /** Measured candidate runs in which the mechanism fired, of {@link candidateRuns}. */
  readonly activations: number
  readonly candidateRuns: number
  /** Measured baseline runs in which it fired (should be 0: the baseline arm runs it off). */
  readonly baselineActivations: number
  /** Fork pairs read on this tier (counted toward activity: each one is a recorded activation). */
  readonly forkActivations: number
  /** Task keys with at least one activated candidate run. */
  readonly activatedTasks: readonly string[]
  readonly equivalence?: EquivalenceRead
  /** Paired read on the activated tasks only. */
  readonly accuracyActivated?: PairedTier
  /** Paired read on the whole tier (context). */
  readonly accuracyTier?: PairedTier
  readonly forks?: ForkRead
  readonly efficiency?: readonly EfficiencyRead[]
  /** Run-status guard, both classes (every tier). */
  readonly status: readonly StatusMismatchRead[]
  /** Fork harm pairs below the narrow bar (active tiers). */
  readonly review: readonly ReviewFlag[]
  /** Inactive tier only: the arms are not equivalent, or the run-status guard fired. Blocks default-on. */
  readonly leaks: boolean
  readonly harms: boolean
  /** Cells (`task` or fork `cellId`) where harm was resolved. */
  readonly harmCells: readonly string[]
  readonly wins: boolean
  /** Why it harms / wins, in words. */
  readonly reasons: readonly string[]
}

/** The adaptive gate's verdict. `mode` tells it apart from a whole-run {@link GateVerdict}. */
export interface AdaptiveGateVerdict {
  readonly mode: "adaptive"
  readonly mechanism: string
  readonly decision: AdaptiveGateDecision
  readonly perTier: readonly AdaptiveTierVerdict[]
  readonly aggregate: {
    /** Mean lift over ACTIVE tiers, activated tasks, points of the paired metric. */
    readonly liftPp: number
    /** Mean raw-token delta over ACTIVE tiers, activated tasks, percent. */
    readonly tokenOverheadPct: number
    /** Mean billed-token delta over ACTIVE tiers, activated tasks, percent. */
    readonly billedTokenOverheadPct: number
    /** ACTIVE tiers. */
    readonly tiersCovered: number
  }
  readonly rationale: string
  readonly baselineVariantId: string
  readonly candidateVariantId: string
}

const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const runKey = (c: H3Cell): string => `${taskKeyOf(c)}|${c.run}`

const metricValue = (c: H3Cell, m: EfficiencyMetric): number | null => {
  switch (m) {
    case "model-wall-ms":
      return c.modelWallMs ?? (c.durationMs > 0 ? c.durationMs : null)
    case "model-calls":
      return c.modelCalls ?? null
    case "billed-tokens":
      return c.billedTokens ?? (c.tokens > 0 ? c.tokens : null)
  }
}

function perSolved(cells: readonly H3Cell[], m: EfficiencyMetric): number | null {
  const vals = cells.flatMap((c) => {
    const v = metricValue(c, m)
    return v === null ? [] : [v]
  })
  const solved = cells.filter((c) => c.solved).length
  if (vals.length === 0 || solved === 0) return null
  return vals.reduce((a, b) => a + b, 0) / solved
}

function efficiencyOf(base: readonly H3Cell[], cand: readonly H3Cell[], policy: AdaptiveGatePolicy): EfficiencyRead[] {
  const candByRun = new Map(cand.map((c) => [runKey(c), c]))
  return (["model-wall-ms", "model-calls", "billed-tokens"] as const).map((metric) => {
    let lower = 0
    let higher = 0
    for (const b of base) {
      const c = candByRun.get(runKey(b))
      if (!c) continue
      const vb = metricValue(b, metric)
      const vc = metricValue(c, metric)
      if (vb === null || vc === null) continue
      if (vc < vb) lower++
      else if (vc > vb) higher++
    }
    const bp = perSolved(base, metric)
    const cp = perSolved(cand, metric)
    const gainPct = bp !== null && cp !== null && bp > 0 ? (1 - cp / bp) * 100 : null
    const p = mcnemarExactP(lower, higher)
    return {
      metric,
      baselinePerSolved: bp,
      candidatePerSolved: cp,
      gainPct,
      lower,
      higher,
      p,
      gain: gainPct !== null && gainPct >= policy.minEfficiencyGainPct && lower > higher && p < policy.alpha,
      loss: gainPct !== null && gainPct <= -policy.minEfficiencyGainPct && higher > lower && p < policy.alpha,
    }
  })
}

function forkReadOf(pairs: readonly ForkPair[]): ForkRead {
  const rescue = pairs.filter((p) => p.verdict === "rescue").length
  const harm = pairs.filter((p) => p.verdict === "harm").length
  return {
    n: pairs.length,
    rescue,
    harm,
    neutral: pairs.length - rescue - harm,
    rescueCi: wilson(rescue, pairs.length),
    harmCi: wilson(harm, pairs.length),
    signP: mcnemarExactP(rescue, harm),
    harmCells: [...new Set(pairs.filter((p) => p.verdict === "harm").map((p) => p.cellId))].sort(),
  }
}

/** The paired read of one tier's cells (null when no task is in both arms). */
const pairedTierOf = (base: readonly H3Cell[], cand: readonly H3Cell[]): PairedTier | undefined =>
  pairedRead(base, cand).tiers[0]

function equivalenceOf(base: readonly H3Cell[], cand: readonly H3Cell[], policy: AdaptiveGatePolicy): EquivalenceRead {
  const candByRun = new Map(cand.map((c) => [runKey(c), c]))
  const matched = base.flatMap((b) => {
    const c = candByRun.get(runKey(b))
    return c ? [{ b, c }] : []
  })
  const seeded = matched.length > 0 && matched.every(({ b, c }) => b.seed !== undefined && b.seed === c.seed)
  if (seeded) {
    const differing = matched
      .filter(({ b, c }) => b.solved !== c.solved || (b.accuracy ?? -1) !== (c.accuracy ?? -1))
      .map(({ b }) => runKey(b))
      .sort()
    const equivalent = differing.length === 0 || wilson(differing.length, matched.length).lo <= policy.decodeNoiseRate
    return { seeded, pairs: matched.length, differing, equivalent }
  }
  const t = pairedTierOf(base, cand)
  const differing = t ? [...t.collapsedTasks, ...t.gainedTasks, ...(t.bandResolvable ? ["(tier mean)"] : [])] : []
  return { seeded, pairs: matched.length, differing, equivalent: differing.length === 0 }
}

/** Points of the mean metric delta over cells, percent of baseline (0 when baseline is 0). */
function deltaPct(base: readonly H3Cell[], cand: readonly H3Cell[], of: (c: H3Cell) => number | null): number {
  const vals = (cells: readonly H3Cell[]): number[] =>
    cells.flatMap((c) => {
      const v = of(c)
      return v === null ? [] : [v]
    })
  const b = mean(vals(base))
  return b > 0 ? ((mean(vals(cand)) - b) / b) * 100 : 0
}

const solvedRate = (cells: readonly H3Cell[]): number => (cells.length ? cells.filter((c) => c.solved).length / cells.length : 0)

/** The cell's end status contradicts its grade in the named way. */
const mismatches = (c: H3Cell, kind: StatusMismatch): boolean =>
  kind === "pass-ended-non-success" ? c.solved && c.endStatus !== "success" : !c.solved && c.endStatus === "success"

/** Status-bearing runs among `cells`, and how many fall in `kind`. */
function statusCounts(cells: readonly H3Cell[], kind: StatusMismatch): StatusCounts {
  const observed = cells.filter((c) => typeof c.endStatus === "string")
  return { observed: observed.length, hits: observed.filter((c) => mismatches(c, kind)).length }
}

/** Both status-vs-grade classes on one tier, under the whole-run gate's pooled and per-task rule. */
function statusReadsOf(base: readonly H3Cell[], cand: readonly H3Cell[], policy: StatusPolicy): StatusMismatchRead[] {
  return (["pass-ended-non-success", "false-success"] as const).map((kind) => {
    const baseline = statusCounts(base, kind)
    const candidate = statusCounts(cand, kind)
    const pooled = pooledStatusRegression(baseline, candidate, policy)
    const tasks = [...new Set(cand.map(taskKeyOf))]
      .filter((t) =>
        taskStatusRegresses(
          statusCounts(base.filter((c) => taskKeyOf(c) === t), kind),
          statusCounts(cand.filter((c) => taskKeyOf(c) === t), kind),
          policy,
        ),
      )
      .sort()
    return { kind, baseline, candidate, ...(pooled ? { pooled } : {}), tasks, regresses: pooled?.regresses === true || tasks.length > 0 }
  })
}

const describeStatus = (s: StatusMismatchRead): string =>
  `run status ${s.kind} rose ${s.baseline.hits}/${s.baseline.observed} -> ${s.candidate.hits}/${s.candidate.observed}${s.tasks.length ? ` (tasks ${s.tasks.join(", ")})` : ""}`

const describeOutcome = (o: ForkOutcome | undefined): string =>
  o === undefined ? "?" : `${o.solved ? "solved" : "unsolved"} acc ${o.accuracy === null ? "-" : o.accuracy.toFixed(2)}`

function tierVerdict(
  tier: string,
  base: readonly H3Cell[],
  cand: readonly H3Cell[],
  forks: readonly ForkPair[],
  input: AdaptiveGateInput,
  policy: AdaptiveGatePolicy,
): AdaptiveTierVerdict {
  const fired = (c: H3Cell): boolean => runsWithMechanism([input.activityOf(c)], input.mechanism) > 0
  const activated = cand.filter(fired)
  const activatedTasks = [...new Set(activated.map(taskKeyOf))].sort()
  const common = {
    tier,
    activations: activated.length,
    candidateRuns: cand.length,
    baselineActivations: base.filter(fired).length,
    forkActivations: forks.length,
    activatedTasks,
  }
  const status = statusReadsOf(base, cand, policy)
  const statusRegressed = status.filter((s) => s.regresses)
  if (activated.length === 0 && forks.length === 0) {
    const equivalence = equivalenceOf(base, cand, policy)
    const reasons = [
      ...(equivalence.equivalent ? [] : [`LEAK: arms differ on a tier with 0 activations (${equivalence.differing.join(", ")})`]),
      ...statusRegressed.map((s) => `LEAK: ${describeStatus(s)} on a tier with 0 activations`),
    ]
    return {
      ...common,
      state: "inactive",
      equivalence,
      status,
      review: [],
      leaks: reasons.length > 0,
      harms: false,
      harmCells: [],
      wins: false,
      reasons: reasons.length > 0 ? reasons : [`untouched (${equivalence.seeded ? "seeded" : "unseeded"}, ${equivalence.pairs} run pairs)`],
    }
  }

  const inActivated = (c: H3Cell): boolean => activatedTasks.includes(taskKeyOf(c))
  const baseAct = base.filter(inActivated)
  const candAct = cand.filter(inActivated)
  const accuracyActivated = activatedTasks.length ? pairedTierOf(baseAct, candAct) : undefined
  const accuracyTier = pairedTierOf(base, cand)
  const forkRead = forks.length ? forkReadOf(forks) : undefined
  const efficiency = activatedTasks.length ? efficiencyOf(baseAct, candAct, policy) : undefined

  const reasons: string[] = []
  const harmCells = new Set<string>()
  const accDown = (t: PairedTier | undefined, scope: string): boolean => {
    if (!t?.down) return false
    for (const k of t.collapsedTasks) harmCells.add(k)
    if (t.bandResolvable && t.liftPp < 0) for (const x of t.tasks.filter((x) => x.dPp < 0)) harmCells.add(x.task)
    reasons.push(`accuracy loss resolvable on ${scope} (${t.liftPp.toFixed(1)}pp ±${t.stdErrPp.toFixed(1)}${t.collapsedTasks.length ? `; collapsed ${t.collapsedTasks.join(", ")}` : ""})`)
    return true
  }
  const harmActivated = accDown(accuracyActivated, "activated tasks")
  // The whole tier is context: read it only when the activated tasks did not already resolve a loss.
  const harmTier = !harmActivated && accDown(accuracyTier, "the whole tier")
  const harmFork = forkRead !== undefined && forkRead.harm >= policy.minForkHarms && forkRead.harmCi.lo > 0
  if (harmFork && forkRead) {
    for (const c of forkRead.harmCells) harmCells.add(c)
    reasons.push(`fork harm ${forkRead.harm}/${forkRead.n} (95% CI ${(forkRead.harmCi.lo * 100).toFixed(0)}-${(forkRead.harmCi.hi * 100).toFixed(0)}%)`)
  }
  // Below the narrow bar, each harm pair is a review flag: it blocks promotion until a person accepts it.
  const reviewed = new Set(input.reviewedHarmCells ?? [])
  const review: ReviewFlag[] = harmFork
    ? []
    : forks
        .filter((p) => p.verdict === "harm")
        .map((p) => ({ cellId: p.cellId, ...(p.on ? { on: p.on } : {}), ...(p.off ? { off: p.off } : {}), reviewed: reviewed.has(p.cellId) }))
  for (const f of review) {
    reasons.push(`${f.reviewed ? "reviewed" : "REVIEW"}: fork harm pair ${f.cellId} (on ${describeOutcome(f.on)}, off ${describeOutcome(f.off)})`)
  }
  for (const s of statusRegressed) {
    for (const t of s.tasks) harmCells.add(t)
    if (s.tasks.length === 0) harmCells.add(`(tier: ${s.kind})`)
    reasons.push(describeStatus(s))
  }
  const harms = harmActivated || harmTier || harmFork || statusRegressed.length > 0

  const accWin = !harms && (accuracyActivated?.up === true || accuracyTier?.up === true)
  if (accWin) reasons.push(`accuracy lift resolvable (${(accuracyActivated?.liftPp ?? accuracyTier?.liftPp ?? 0).toFixed(1)}pp on activated tasks)`)
  const forkWin = !harms && forkRead !== undefined && forkRead.rescue > forkRead.harm && forkRead.signP < policy.alpha
  if (forkWin && forkRead) reasons.push(`fork rescue ${forkRead.rescue}/${forkRead.n} vs harm ${forkRead.harm} (sign p=${forkRead.signP.toFixed(3)})`)
  const noAccuracyLoss = !harms && solvedRate(candAct) >= solvedRate(baseAct)
  const effGains = (efficiency ?? []).filter((e) => e.gain)
  const effLosses = (efficiency ?? []).filter((e) => e.loss)
  const effWin = noAccuracyLoss && effGains.length > 0 && effLosses.length === 0
  if (effWin) reasons.push(`efficiency gain: ${effGains.map((e) => `${e.metric} per solved task -${(e.gainPct ?? 0).toFixed(0)}% (${e.lower} lower / ${e.higher} higher, p=${e.p.toFixed(3)})`).join("; ")}`)
  else if (effGains.length > 0 && effLosses.length > 0) reasons.push(`efficiency mixed: ${effLosses.map((e) => `${e.metric} +${(-(e.gainPct ?? 0)).toFixed(0)}%`).join(", ")} worse`)
  const wins = accWin || forkWin || effWin
  if (!harms && !wins) reasons.push("no resolvable lift or efficiency gain")

  return {
    ...common,
    state: "active",
    ...(accuracyActivated ? { accuracyActivated } : {}),
    ...(accuracyTier ? { accuracyTier } : {}),
    ...(forkRead ? { forks: forkRead } : {}),
    ...(efficiency ? { efficiency } : {}),
    status,
    review,
    leaks: false,
    harms,
    harmCells: [...harmCells].sort(),
    wins,
    reasons,
  }
}

/** Matches a fork pair to the mechanism: its activation key contains the fragment, or its mechanism name equals it. */
const forkMatches = (p: ForkPair, mechanism: string): boolean => p.activation.includes(mechanism) || p.mech === mechanism

/**
 * The adaptive lift gate (see the file header for the rule).
 *
 * @param input Both arms, the mechanism's activity key, cell activity, optional fork pairs.
 * @param policy Thresholds; {@link DEFAULT_ADAPTIVE_POLICY} by default.
 * @returns Per-tier verdicts and the overall decision.
 */
export function evaluateAdaptiveGate(
  input: AdaptiveGateInput,
  policy: AdaptiveGatePolicy = DEFAULT_ADAPTIVE_POLICY,
): AdaptiveGateVerdict {
  const base = input.baseline.filter(isMeasured)
  const cand = input.candidate.filter(isMeasured)
  const forks = (input.forkPairs ?? []).filter(
    (p) => forkMatches(p, input.mechanism) && (policy.forkPairs === "strict" ? p.strict : p.lenient),
  )
  const tiers = [...new Set([...base, ...cand].map((c) => c.tier).concat(forks.map((p) => p.tier)))].sort()
  const perTier = tiers.map((t) =>
    tierVerdict(
      t,
      base.filter((c) => c.tier === t),
      cand.filter((c) => c.tier === t),
      forks.filter((p) => p.tier === t),
      input,
      policy,
    ),
  )

  const active = perTier.filter((t) => t.state === "active")
  const harmed = active.filter((t) => t.harms)
  const leaked = perTier.filter((t) => t.leaks)
  const unreviewed = perTier.flatMap((t) => t.review.filter((f) => !f.reviewed).map((f) => f.cellId))
  const decision: AdaptiveGateDecision =
    harmed.length > 0
      ? "narrow-predicate"
      : active.length === 0
        ? leaked.length > 0
          ? "opt-in"
          : "inert"
        : active.some((t) => t.wins) && leaked.length === 0 && unreviewed.length === 0
          ? "default-on-adaptive"
          : "opt-in"

  const inActivated = (t: AdaptiveTierVerdict) => (c: H3Cell): boolean => c.tier === t.tier && t.activatedTasks.includes(taskKeyOf(c))
  const aggregate = {
    liftPp: mean(active.map((t) => t.accuracyActivated?.liftPp ?? 0)),
    tokenOverheadPct: mean(active.map((t) => deltaPct(base.filter(inActivated(t)), cand.filter(inActivated(t)), (c) => (c.tokens > 0 ? c.tokens : null)))),
    billedTokenOverheadPct: mean(
      active.map((t) => deltaPct(base.filter(inActivated(t)), cand.filter(inActivated(t)), (c) => c.billedTokens ?? (c.tokens > 0 ? c.tokens : null))),
    ),
    tiersCovered: active.length,
  }

  const variant = cand[0]?.variant ?? base[0]?.variant ?? "ra-default"
  const tierLine = (t: AdaptiveTierVerdict): string => {
    const head = `${t.tier} ${t.state.toUpperCase()} (${t.activations}/${t.candidateRuns} runs${t.forkActivations ? `, ${t.forkActivations} fork pairs` : ""}${t.baselineActivations ? `; fired in ${t.baselineActivations} baseline runs` : ""})`
    const tag = t.state === "inactive" ? "" : t.harms ? " HARM" : t.wins ? " WIN" : " NEUTRAL"
    const cells = t.harmCells.length ? ` [cells: ${t.harmCells.join(", ")}]` : ""
    return `${head}${tag}: ${t.reasons.join("; ")}${cells}`
  }
  const leakNote = leaked.length ? ` · inactive tier(s) not untouched: ${leaked.map((t) => t.tier).join(", ")}` : ""
  const reviewNote = unreviewed.length
    ? ` · fork harm pair(s) awaiting review (block default-on; accept with --reviewed-harm): ${unreviewed.join(", ")}`
    : ""
  const rationale = `${decision.toUpperCase()} · mechanism ${input.mechanism}${leakNote}${reviewNote}\n  ${perTier.map(tierLine).join("\n  ")}`

  return {
    mode: "adaptive",
    mechanism: input.mechanism,
    decision,
    perTier,
    aggregate,
    rationale,
    baselineVariantId: input.baselineLabel ?? `off:${variant}`,
    candidateVariantId: input.candidateLabel ?? `on:${variant}`,
  }
}
