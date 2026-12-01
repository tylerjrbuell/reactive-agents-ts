// File: src/gate/gate.ts
import {
  agrestiSpread,
  agrestiStdErr,
  asBenchDimension,
  isCellInconclusive,
  isSolved,
  measuredRuns,
  passKEstimate,
} from "../report-format.js";
import type { SessionReport, TaskVariantReport } from "../types.js";
import { fisherExactP, holmAdjust, mcnemarOf, pairByRun, pairedLift, runsNeededFor } from "./exact.js";
import {
  DEFAULT_LIFT_POLICY,
  DEFAULT_PROMOTION_SIGNIFICANCE_K,
  DEFAULT_STATUS_REGRESSION_PP,
  DEFAULT_STATUS_REGRESSION_RUNS,
  DEFAULT_TASK_REGRESSION_ALPHA,
  DEFAULT_TASK_REGRESSION_MIN_DROP_PP,
  DEFAULT_TASK_REGRESSION_MIN_RUNS,
  DEFAULT_TASK_STATUS_MIN_RUNS,
  DEFAULT_TASK_STATUS_REGRESSION_RATE,
  type ClassVerdict,
  type GateDecision,
  type GateVerdict,
  type LiftGateOptions,
  type LiftPolicy,
  type TaskClass,
  type TierEvidence,
  scoredTokenOverheadPct,
} from "./types.js";

/**
 * The tag that discriminates a long-horizon task (audit 06). The gate reads
 * this off the task descriptors passed in `LiftGateOptions.tasks` — it never
 * hardcodes task IDs, so new long-horizon tasks are classified automatically by
 * carrying the tag.
 */
export const LONG_HORIZON_TAG = "horizon:long";

function mean(xs: readonly number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function maxOf(xs: readonly number[]): number {
  return xs.reduce((m, x) => (x > m ? x : m), 0);
}

/**
 * The spread (0..1 score units) of a single cell's per-run metric.
 *
 * Why not just the sample standard deviation: it is 0 whenever every run in the
 * cell scored alike — trivially true at n=1, and common for saturated cells
 * ([1,1,1]). A zero spread makes the noise floor zero, and a zero floor means
 * any difference at all reads as "significant". That was the original defect.
 *
 * So we use the Agresti-smoothed Bernoulli spread √(p̃(1−p̃)) with
 * p̃ = (x+1)/(n+2). It is strictly positive for every n, and because every
 * metric here is bounded to [0,1], p(1−p) upper-bounds the true variance of a
 * graded score with the same mean — the estimate is conservative by
 * construction. It also converges toward the observed rate as n grows.
 */
function cellSpread(r: TaskVariantReport, metric: string): number {
  return agrestiSpread(metricScore(r, metric) ?? 0, measuredCountOf(r));
}

/** Standard error of one cell's mean: sd/√n. `n=0` (no runs) → treat as n=1. */
function cellStdErr(r: TaskVariantReport, metric: string): number {
  return agrestiStdErr(metricScore(r, metric) ?? 0, measuredCountOf(r));
}

/** Runs whose accuracy was actually MEASURED — the only ones evidence may count. */
function measuredCountOf(r: TaskVariantReport): number {
  return measuredRuns(r.runs ?? []).length;
}

/**
 * The cell's mean on `metric`, over MEASURED runs only.
 *
 * A metric ABSENT from `meanScores` stays `undefined` → tier inconclusive
 * (pre-existing contract: a cell that never declared the metric cannot feed a
 * comparison). When the metric IS declared, the stored mean is not trusted as
 * a value: the runner computes it over ALL runs, so a judge-outage run's
 * placeholder 0 would drag it down and turn an infrastructure failure into
 * fake model failure. The value is recomputed from the per-run scores — a run
 * with no entry contributes the legacy 0 (byte-identical to the stored mean on
 * fully-measured reports); a run whose entry is INCONCLUSIVE leaves numerator
 * and denominator entirely; every entry inconclusive → `undefined` (there is
 * NO measured value, and the stored polluted mean must not resurrect the fake
 * 0). Aggregate-only dimensions (`reliability`) and `runs: []` cells keep the
 * stored mean.
 */
function metricScore(r: TaskVariantReport, metric: string): number | undefined {
  const stored = r.meanScores.find((s) => s.dimension === metric)?.score;
  if (stored === undefined) return undefined;

  const contributions: number[] = [];
  let sawDimension = false;
  for (const run of r.runs ?? []) {
    const d = run.dimensions.find((x) => x.dimension === metric);
    if (d === undefined) {
      contributions.push(0); // legacy zero-fill for a run missing the dimension
      continue;
    }
    sawDimension = true;
    if (asBenchDimension(d).scoreState === "inconclusive") continue;
    contributions.push(d.score);
  }
  if (!sawDimension) return stored; // no per-run data for this dimension
  return contributions.length > 0 ? mean(contributions) : undefined;
}

/** Set of task IDs classified `long-horizon` from the supplied descriptors. */
function longHorizonIds(options: LiftGateOptions | undefined): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const t of options?.tasks ?? []) {
    if ((t.tags ?? []).includes(LONG_HORIZON_TAG)) ids.add(t.id);
  }
  return ids;
}

/**
 * Build the evidence row for one (model × task-class) cell. The ONLY thing that
 * differs by class is the cost half of `passes`:
 *
 * - `short` — token overhead ≤ `maxTokenOverheadPct` (historical rule).
 * - `long-horizon` — cost-per-verified-deliverable. The candidate must bank
 *   verified deliverables (pass-rate > 0 ⇒ finite CPD) and must not make the
 *   deliverable more expensive per unit than the baseline UNLESS it delivers a
 *   higher pass-rate. Raw token growth alone never fails the gate; zero
 *   delivery (infinite CPD) always does.
 */
/**
 * Per-cell pass^8: prefer the producer's estimate (`TaskVariantReport.passK`),
 * else compute from the raw runs — old persisted reports carry runs but not
 * passK. `undefined` when the cell has fewer than 8 runs.
 */
function cellPass8(r: TaskVariantReport): number | undefined {
  const fromReport = r.passK?.find((e) => e.k === 8)?.estimate;
  if (fromReport !== undefined) return fromReport;
  // MEASURED runs only — an inconclusive run is not a draw from the solve
  // distribution (same rule as `passKOf`). An inconclusive CELL never yields
  // an estimate at all.
  if (isCellInconclusive(r)) return undefined;
  const runs = measuredRuns(r.runs ?? []);
  return passKEstimate(runs.length, runs.filter(isSolved).length, 8);
}

/** Runs carrying a trace-derived end status, and how many of them did not end `success`. */
function endStatusCounts(cells: readonly TaskVariantReport[]): { observed: number; nonSuccess: number } {
  let observed = 0;
  let nonSuccess = 0;
  for (const cell of cells) {
    for (const run of cell.runs ?? []) {
      if (run.endStatus === undefined) continue;
      observed++;
      if (run.endStatus !== "success") nonSuccess++;
    }
  }
  return { observed, nonSuccess };
}

/**
 * Per-task run-status read: tasks whose candidate runs end non-success in
 * (nearly) all runs while the same task's baseline did not. Compared against
 * each task's OWN baseline, so abstention tasks (non-success is correct) stay quiet.
 */
function taskStatusRegressions(
  pairs: readonly { id: string; b: TaskVariantReport; c: TaskVariantReport }[],
  policy: LiftPolicy,
): NonNullable<TierEvidence["taskStatusRegressions"]> {
  const rate = policy.taskStatusRegressionRate ?? DEFAULT_TASK_STATUS_REGRESSION_RATE;
  const minRuns = policy.minTaskStatusRuns ?? DEFAULT_TASK_STATUS_MIN_RUNS;
  const out: Array<NonNullable<TierEvidence["taskStatusRegressions"]>[number]> = [];
  for (const { id, b, c } of pairs) {
    const bs = endStatusCounts([b]);
    const cs = endStatusCounts([c]);
    if (bs.observed < minRuns || cs.observed < minRuns) continue;
    const delta = cs.nonSuccess / cs.observed - bs.nonSuccess / bs.observed;
    if (cs.nonSuccess >= Math.ceil(rate * cs.observed) && delta >= rate) {
      out.push({
        taskId: id,
        baselineNonSuccess: bs.nonSuccess,
        baselineRuns: bs.observed,
        candidateNonSuccess: cs.nonSuccess,
        candidateRuns: cs.observed,
      });
    }
  }
  return out;
}

/** Measured runs of a cell as run-index-keyed solved flags (position when indices collide). */
function solvedFlags(r: TaskVariantReport): { index: number; solved: boolean }[] {
  const runs = measuredRuns(r.runs ?? []);
  const unique = new Set(runs.map((x) => x.runIndex)).size === runs.length;
  return runs.map((x, i) => ({ index: unique ? x.runIndex : i, solved: isSolved(x) }));
}

/** Per-task Fisher p and a tier-wide exact McNemar over the paired cells (additive evidence). */
function exactEvidence(
  pairs: readonly { id: string; b: TaskVariantReport; c: TaskVariantReport }[],
): TierEvidence["exact"] {
  if (pairs.length === 0) return undefined;
  const rows = pairs.map(({ id, b, c }) => {
    const bf = solvedFlags(b);
    const cf = solvedFlags(c);
    const baselineSolved = bf.filter((x) => x.solved).length;
    const candidateSolved = cf.filter((x) => x.solved).length;
    return {
      row: {
        taskId: id,
        baselineSolved,
        baselineRuns: bf.length,
        candidateSolved,
        candidateRuns: cf.length,
        fisherP: fisherExactP(baselineSolved, bf.length, candidateSolved, cf.length),
      },
      paired: pairByRun(bf, cf),
    };
  });
  return { perTask: rows.map((r) => r.row), mcnemar: mcnemarOf(rows.map((r) => r.paired)) };
}

function computeEvidence(
  model: string,
  base: readonly TaskVariantReport[],
  cand: readonly TaskVariantReport[],
  policy: LiftPolicy,
  taskClass: TaskClass,
  tokenFree = false,
): TierEvidence {
  const promotionK = policy.promotionSignificanceK ?? DEFAULT_PROMOTION_SIGNIFICANCE_K;

  // ── Paired per-task join (arXiv:2411.00640) ────────────────────────────────
  // The old code compared POOLED arm means. If a task was measured in one arm
  // only (errored, or simply not run), the two arms silently compared
  // DIFFERENT task sets and the "lift" was an artifact of composition. Every
  // estimate below is built from tasks present in BOTH arms; the rest are
  // excluded AND reported on `unpairedTaskIds` — never silently pooled.
  //
  // One cell per (task × model × variant) by construction (SessionReport
  // contract); should a duplicate ever appear, the first cell wins.
  const byTask = (rows: readonly TaskVariantReport[]): Map<string, TaskVariantReport> => {
    const m = new Map<string, TaskVariantReport>();
    for (const r of rows) if (!m.has(r.taskId)) m.set(r.taskId, r);
    return m;
  };
  const baseByTask = byTask(base);
  const candByTask = byTask(cand);
  const allTaskIds = [...new Set([...baseByTask.keys(), ...candByTask.keys()])];
  const pairs = allTaskIds
    .filter((id) => baseByTask.has(id) && candByTask.has(id))
    .map((id) => ({ id, b: baseByTask.get(id)!, c: candByTask.get(id)! }));
  const unpairedTaskIds = allTaskIds
    .filter((id) => !(baseByTask.has(id) && candByTask.has(id)))
    .sort();
  const pairedBase = pairs.map((p) => p.b);
  const pairedCand = pairs.map((p) => p.c);
  const pairedCells = [...pairedBase, ...pairedCand];

  // Zero pairs = the arms share no task at all: there is nothing to compare,
  // and fabricating a lift from disjoint task sets is exactly the disease.
  // `isCellInconclusive` also flips any cell with > 20% inconclusive RUNS
  // (judge outage / stub judge) — a mostly-unmeasured cell may not feed a
  // verdict, and its inconclusive runs may never be silently dropped.
  const inconclusive =
    pairs.length === 0 ||
    pairedCells.some((r) => isCellInconclusive(r)) ||
    pairedCells.some((r) => metricScore(r, policy.metric) === undefined);

  // Per task t: d_t = p̂_cand,t − p̂_base,t, se_t² = se_base,t² + se_cand,t².
  const perTask = pairs.map(({ id, b, c }) => ({
    taskId: id,
    dPp:
      ((metricScore(c, policy.metric) ?? 0) - (metricScore(b, policy.metric) ?? 0)) * 100,
    sePp:
      Math.sqrt(
        cellStdErr(b, policy.metric) ** 2 + cellStdErr(c, policy.metric) ** 2,
      ) * 100,
  }));
  const T = perTask.length;

  const baselineMetric = mean(pairedBase.map((r) => metricScore(r, policy.metric) ?? 0));
  const candidateMetric = mean(pairedCand.map((r) => metricScore(r, policy.metric) ?? 0));
  // D̄ = mean of per-task diffs. With identical task sets in both arms this
  // equals the old difference-of-pooled-means, so well-formed reports are
  // numerically unchanged; they diverge exactly when composition diverges.
  const dBar = mean(perTask.map((p) => p.dPp / 100));
  const liftPp = dBar * 100;

  const baseTokens = mean(pairedBase.map((r) => r.meanTokens));
  const candTokens = mean(pairedCand.map((r) => r.meanTokens));
  const tokenOverheadPct =
    baseTokens === 0 ? 0 : ((candTokens - baseTokens) / baseTokens) * 100;

  // Billed leg (2026-08-24 amendment §4). Both figures are computed and both
  // are reported; `policy.tokenLeg` decides which one the AND is evaluated on.
  // Raw is NEVER dropped — archived reports and prior verdicts stay auditable.
  //
  // The `??` fallbacks are load-bearing, not defensive noise: a SessionReport
  // archived before this amendment carries neither field, and `mean(undefined)`
  // is NaN — which fails `<= maxTokenOverheadPct` and would silently flip every
  // archived report's cost verdict to false. Falling back to the raw figure
  // makes an un-instrumented report score exactly as it did pre-amendment.
  const baseBilled = mean(pairedBase.map((r) => r.meanBilledTokens ?? r.meanTokens));
  const candBilled = mean(pairedCand.map((r) => r.meanBilledTokens ?? r.meanTokens));
  const billedTokenOverheadPct =
    baseBilled === 0 ? 0 : ((candBilled - baseBilled) / baseBilled) * 100;
  const candCacheRead = mean(pairedCand.map((r) => r.meanCacheReadTokens ?? 0));
  const cacheHitRate = candTokens === 0 ? 0 : candCacheRead / candTokens;

  const billedTokenRatio = baseBilled === 0 ? 0 : candBilled / baseBilled;

  // ── Run-status guard ───────────────────────────────────────────────────────
  // Accuracy grades the answer; `run-completed.status` says how the run ended.
  // A harness change that ends correct runs as `failure` is invisible to the
  // metric. Both arms need status-bearing runs, else the guard stays silent.
  const bStat = endStatusCounts(pairedBase);
  const cStat = endStatusCounts(pairedCand);
  let runStatus: TierEvidence["runStatus"];
  let statusRegresses = false;
  if (bStat.observed > 0 && cStat.observed > 0) {
    const baseRate = bStat.nonSuccess / bStat.observed;
    const candRate = cStat.nonSuccess / cStat.observed;
    const deltaPp = (candRate - baseRate) * 100;
    const excessRuns = cStat.nonSuccess - baseRate * cStat.observed;
    runStatus = {
      baselineRuns: bStat.observed,
      candidateRuns: cStat.observed,
      baselineNonSuccess: bStat.nonSuccess,
      candidateNonSuccess: cStat.nonSuccess,
      deltaPp,
      excessRuns,
    };
    statusRegresses =
      !inconclusive &&
      deltaPp >= (policy.maxStatusRegressionPp ?? DEFAULT_STATUS_REGRESSION_PP) &&
      excessRuns >= (policy.minStatusRegressionRuns ?? DEFAULT_STATUS_REGRESSION_RUNS);
  }
  // Per-task read: the pooled rate dilutes a task that flipped wholesale. Like
  // the pooled read it needs no accuracy power; unlike it, it also speaks on an
  // accuracy-INCONCLUSIVE tier (judge outage): `endStatus` comes from the trace,
  // not the judge (the real qwen tier was inconclusive and hid its regression).
  const taskRegs = taskStatusRegressions(pairs, policy);
  if (taskRegs.length > 0) statusRegresses = true;

  const variance = maxOf(pairedCells.map((r) => r.variance));

  // ── SE(D̄): the larger of two noise sources (see `pairedLift`) ─────────────
  // Within-cell sampling noise shrinks with runs; the between-task clustered
  // term never does, only more tasks do. Taking the max means a
  // task-heterogeneous "effect" cannot buy significance by hammering the same
  // two tasks with more runs. Shared with the H3 verdict via `exact.ts`.
  const { stdErrPp } = pairedLift(perTask);
  const noisePp = policy.significanceK * stdErrPp;
  const promotionNoisePp = promotionK * stdErrPp;

  const minRunsObserved =
    pairedCells.length === 0
      ? 0
      : Math.min(...pairedCells.map((r) => measuredCountOf(r)));
  const underpowered = minRunsObserved < policy.minRuns;

  // Runs per cell to resolve `minLiftPp` at the observed spread, 80% power, on
  // the mean of T tasks. Uses the PROMOTION band: the bar a re-run must clear.
  const sd = maxOf(pairedCells.map((r) => cellSpread(r, policy.metric)));
  const runsNeeded = runsNeededFor(sd, policy.minLiftPp, T, promotionK);
  const exact = exactEvidence(pairs);

  // An underpowered tier may neither pass nor regress: we did not look hard
  // enough to say anything, and saying "no effect" would be a lie.
  //
  // `significant` stays on the EXPLORATORY band (significanceK, default 1σ):
  // it feeds `regresses` (a 1σ regression still rejects — conservative) and
  // the receipt's "we saw something" read. PROMOTION (`passes` → default-on)
  // demands the 95% band: a 68% band promotes a coin flip ~1 time in 3.
  const significant = !underpowered && Math.abs(liftPp) > noisePp;
  const promotable = !underpowered && Math.abs(liftPp) > promotionNoisePp;

  // ── pass^8 reliability hook (tau-bench) ────────────────────────────────────
  // Present only when EVERY paired cell in BOTH arms carries n ≥ 8. A mean
  // lift bought by gutting run-to-run consistency must not reach default-on;
  // when the data cannot support pass^8 the receipt says "underpowered" and
  // the hook never blocks.
  let passK: TierEvidence["passK"];
  if (T > 0) {
    const basePass8 = pairedBase.map(cellPass8);
    const candPass8 = pairedCand.map(cellPass8);
    if (basePass8.every((e) => e !== undefined) && candPass8.every((e) => e !== undefined)) {
      const baseline = mean(basePass8.map((e) => e ?? 0));
      const candidate = mean(candPass8.map((e) => e ?? 0));
      passK = { k: 8, baseline, candidate, nonRegression: candidate >= baseline - 0.01 };
    }
  }
  const passKOk = passK === undefined || passK.nonRegression;

  // Cost half of the bar — the sole class-dependent decision.
  let costOk: boolean;
  let longHorizonFields: Pick<TierEvidence, "taskClass" | "costPerDeliverable"> = {};
  if (taskClass === "long-horizon") {
    // Long-horizon CPD keeps the RAW numerator for now. Switching it is a
    // separate ruling the 2026-08-24 amendment deliberately did not make.
    //
    // Deliverable-check pass-rate = the partial-credit metric score (0..1),
    // already computed in the result rows. CPD = tokens ÷ pass-rate.
    const candCPD =
      candidateMetric > 0 ? candTokens / candidateMetric : Number.POSITIVE_INFINITY;
    const baseCPD =
      baselineMetric > 0 ? baseTokens / baselineMetric : Number.POSITIVE_INFINITY;
    const zeroDelivery = candidateMetric <= 0;
    costOk =
      !zeroDelivery && (candCPD <= baseCPD || candidateMetric >= baselineMetric);
    longHorizonFields = { taskClass: "long-horizon", costPerDeliverable: candCPD };
  } else {
    const scoredOverheadPct =
      policy.tokenLeg === "raw" ? tokenOverheadPct : billedTokenOverheadPct;
    costOk = scoredOverheadPct <= policy.maxTokenOverheadPct;
  }
  // Token-free tier (local model): the cost leg is reported, never binding.
  if (tokenFree) costOk = true;

  // Promotion demands the 95% band (`promotable`) AND pass^8 non-regression
  // when measurable; the exploratory band still drives `regresses` so a 1σ
  // regression keeps its veto (stricter in both directions, never looser).
  const passes =
    !inconclusive &&
    !underpowered &&
    !statusRegresses &&
    promotable &&
    liftPp >= policy.minLiftPp &&
    costOk &&
    passKOk;
  // The status guard needs no accuracy power: it reads run outcomes, not scores.
  const regresses =
    statusRegresses || (!inconclusive && !underpowered && significant && liftPp < 0);

  // NOTE: when `inconclusive` is true, the numeric fields below are not meaningful — consumers MUST gate on `inconclusive` before reading liftPp/tokenOverheadPct.
  return {
    tier: model,
    baselineMetric,
    candidateMetric,
    liftPp,
    tokenOverheadPct,
    billedTokenOverheadPct,
    billedTokenRatio,
    ...(runStatus !== undefined ? { runStatus, taskStatusRegressions: taskRegs } : {}),
    statusRegresses,
    cacheHitRate,
    variance,
    noisePp,
    promotionNoisePp,
    stdErrPp,
    perTask,
    unpairedTaskIds,
    minRunsObserved,
    underpowered,
    runsNeeded,
    ...(exact !== undefined ? { exact } : {}),
    significant,
    inconclusive,
    passes,
    regresses,
    ...(passK !== undefined ? { passK } : {}),
    ...longHorizonFields,
    ...(tokenFree ? { tokenFree: true as const } : {}),
  };
}

export function projectTierEvidence(
  report: SessionReport,
  baselineVariantId: string,
  candidateVariantId: string,
  policy: LiftPolicy = DEFAULT_LIFT_POLICY,
  options?: LiftGateOptions,
): readonly TierEvidence[] {
  const reports = report.taskReports ?? [];
  const longIds = longHorizonIds(options);
  const models = Array.from(new Set(reports.map((r) => r.modelVariantId)));
  const evidence: TierEvidence[] = [];

  for (const model of models) {
    const tokenFree = options?.isTokenFreeTier?.(model) === true;
    const base = reports.filter(
      (r) => r.modelVariantId === model && r.variantId === baselineVariantId,
    );
    const cand = reports.filter(
      (r) => r.modelVariantId === model && r.variantId === candidateVariantId,
    );
    if (base.length === 0 || cand.length === 0) continue;

    // Partition this model's cells by task class. When no long-horizon task is
    // classified (no options, or none tagged), the long partitions are empty
    // and only the historical short row is emitted → byte-identical output.
    const isLong = (r: TaskVariantReport): boolean => longIds.has(r.taskId);
    const shortBase = base.filter((r) => !isLong(r));
    const shortCand = cand.filter((r) => !isLong(r));
    const longBase = base.filter(isLong);
    const longCand = cand.filter(isLong);

    if (shortBase.length > 0 && shortCand.length > 0) {
      evidence.push(computeEvidence(model, shortBase, shortCand, policy, "short", tokenFree));
    }
    if (longBase.length > 0 && longCand.length > 0) {
      evidence.push(
        computeEvidence(model, longBase, longCand, policy, "long-horizon", tokenFree),
      );
    }
  }

  return applyTaskRegressionVeto(evidence, policy);
}

/**
 * The per-task accuracy veto (rule and numbers: `DEFAULT_TASK_REGRESSION_ALPHA`
 * in `types.ts`). Runs over the WHOLE verdict, not per tier, so the Holm family
 * is every eligible task on every tier and the false-veto rate is bounded per
 * verdict. Reads the exact rows `computeEvidence` already produced; a tier
 * with a vetoed task gains `taskRegressions`, `regresses`, and loses `passes`.
 */
function applyTaskRegressionVeto(
  evidence: readonly TierEvidence[],
  policy: LiftPolicy,
): TierEvidence[] {
  const alpha = policy.taskRegressionAlpha ?? DEFAULT_TASK_REGRESSION_ALPHA;
  const minDropPp = policy.minTaskRegressionDropPp ?? DEFAULT_TASK_REGRESSION_MIN_DROP_PP;
  const minRuns = policy.minTaskRegressionRuns ?? DEFAULT_TASK_REGRESSION_MIN_RUNS;

  const family = evidence.flatMap((t, tierIdx) =>
    t.inconclusive
      ? []
      : (t.exact?.perTask ?? [])
          .filter((x) => x.baselineRuns >= minRuns && x.candidateRuns >= minRuns)
          .map((x) => ({ tierIdx, x })),
  );
  const holm = holmAdjust(family.map((f) => f.x.fisherP));
  const vetoed = new Map<number, NonNullable<TierEvidence["taskRegressions"]>[number][]>();
  family.forEach(({ tierIdx, x }, i) => {
    const holmP = holm[i] ?? 1;
    const dropPp = (x.baselineSolved / x.baselineRuns - x.candidateSolved / x.candidateRuns) * 100;
    if (dropPp < minDropPp || holmP >= alpha) return;
    const list = vetoed.get(tierIdx) ?? [];
    list.push({ ...x, dropPp, holmP });
    vetoed.set(tierIdx, list);
  });

  return evidence.map((t, i) => {
    const regs = vetoed.get(i);
    return regs === undefined
      ? t
      : { ...t, taskRegressions: regs, regresses: true, passes: false };
  });
}

/** Distinct measurement tiers (models) covered — not the raw row count. */
function tiersCoveredOf(perTier: readonly TierEvidence[]): number {
  return new Set(perTier.map((t) => t.tier)).size;
}

/** The decision function, applied to a set of evidence rows (all or one class). */
function decide(
  perTier: readonly TierEvidence[],
  policy: LiftPolicy,
): {
  decision: GateDecision;
  aggregate: ClassVerdict["aggregate"];
  partial: boolean;
} {
  const partial = perTier.some((t) => t.inconclusive);
  const tiersCovered = tiersCoveredOf(perTier);
  const conclusive = perTier.filter((t) => !t.inconclusive);
  const aggregate = {
    liftPp: mean(conclusive.map((t) => t.liftPp)),
    tokenOverheadPct: mean(conclusive.map((t) => t.tokenOverheadPct)),
    billedTokenOverheadPct: mean(conclusive.map((t) => t.billedTokenOverheadPct)),
    tiersCovered,
  };

  let decision: GateDecision;
  if (perTier.some((t) => t.regresses)) {
    // A confirmed regression at adequate n outranks everything.
    decision = "reject";
  } else if (perTier.some((t) => t.underpowered)) {
    // Not "no effect" — not enough samples to say. Reported as itself so an
    // under-sampled run can never masquerade as evidence in either direction.
    decision = "underpowered";
  } else if (
    !partial &&
    tiersCovered >= policy.minTiers &&
    perTier.length > 0 &&
    perTier.every((t) => t.passes)
  ) {
    decision = "default-on";
  } else {
    decision = "opt-in";
  }

  return { decision, aggregate, partial };
}

function buildRationale(
  decision: GateDecision,
  aggregate: GateVerdict["aggregate"],
  partial: boolean,
  policy: LiftPolicy,
  /** True when at least one tier's |lift| cleared its noise bar. */
  anySignificant = true,
  statusRegressed: readonly string[] = [],
  accuracyRegressed = false,
  /** `task on tier` labels the per-task veto fired on. */
  taskRegressed: readonly string[] = [],
): string {
  const lift = aggregate.liftPp.toFixed(1);
  // Print the leg the verdict was actually SCORED on, labeled. Printing the
  // raw figure while deciding on the billed one made the headline number and
  // the decision disagree with no way for a reader to tell.
  const tok = scoredTokenOverheadPct(aggregate, policy).toFixed(1);
  const base =
    `${decision.toUpperCase()} · ${aggregate.tiersCovered} tier(s) · ${lift}pp lift · ` +
    `${tok}% ${policy.tokenLeg} tok`;
  if (decision === "underpowered")
    return `${base} — too few runs to resolve ≥${policy.minLiftPp}pp; this is NOT evidence of no effect`;
  if (decision === "reject") {
    // The per-task veto is named first: a tier mean that looks flat is exactly
    // the case it exists for, so "a tier significantly regresses" would mislead.
    if (taskRegressed.length > 0)
      return `${base} — task regression veto: ${taskRegressed.join(", ")} (per-task Fisher exact, Holm-adjusted; the tier mean dilutes this)`;
    return statusRegressed.length > 0 && !accuracyRegressed
      ? `${base} — run-status regression on ${statusRegressed.join(", ")}: runs end non-success far more often than baseline (accuracy cannot see this)`
      : `${base} — a tier significantly regresses`;
  }
  if (decision === "default-on") return `${base} — clears ≥${policy.minLiftPp}pp ∧ ≤${policy.maxTokenOverheadPct}% on all tiers`;
  if (partial) return `${base} — inconclusive tier blocks promotion`;
  // A result inside the noise band measured NOTHING. Printing "below the
  // promotion bar" makes it read as a near-miss, and "opt-in" reads as a weak
  // endorsement — both wrong. Observed on a real ablation whose two n=3 runs of
  // the SAME comparison flipped sign (+4.5pp, then -10.6pp).
  if (!anySignificant)
    return `${base} — within the noise floor; no measurable effect (NOT evidence of equivalence)`;
  return `${base} — below the promotion bar`;
}

export function evaluateLiftGate(
  report: SessionReport,
  baselineVariantId: string,
  candidateVariantId: string,
  policy: LiftPolicy = DEFAULT_LIFT_POLICY,
  options?: LiftGateOptions,
): GateVerdict {
  const perTier = projectTierEvidence(
    report,
    baselineVariantId,
    candidateVariantId,
    policy,
    options,
  );

  const top = decide(perTier, policy);

  // Per-class breakdown — emitted only when the long-horizon class is actually
  // present, otherwise the verdict is byte-identical to the pre-amendment shape.
  const classes = Array.from(
    new Set(perTier.map((t): TaskClass => t.taskClass ?? "short")),
  );
  const byClass: readonly ClassVerdict[] | undefined = classes.includes(
    "long-horizon",
  )
    ? classes.map((taskClass): ClassVerdict => {
        const rows = perTier.filter(
          (t) => (t.taskClass ?? "short") === taskClass,
        );
        const d = decide(rows, policy);
        return {
          taskClass,
          decision: d.decision,
          perTier: rows,
          aggregate: d.aggregate,
          partial: d.partial,
        };
      })
    : undefined;

  return {
    decision: top.decision,
    perTier,
    aggregate: top.aggregate,
    partial: top.partial,
    rationale: buildRationale(
      top.decision,
      top.aggregate,
      top.partial,
      policy,
      perTier.some((t) => t.significant),
      perTier.filter((t) => t.statusRegresses).map((t) => t.tier),
      perTier.some(
        (t) => t.regresses && !t.statusRegresses && (t.taskRegressions ?? []).length === 0,
      ),
      perTier.flatMap((t) =>
        (t.taskRegressions ?? []).map(
          (x) => `${x.taskId} on ${t.tier} (${x.baselineSolved}/${x.baselineRuns} → ${x.candidateSolved}/${x.candidateRuns})`,
        ),
      ),
    ),
    baselineVariantId,
    candidateVariantId,
    ...(byClass ? { byClass } : {}),
  };
}
