import {
  DEFAULT_LIFT_POLICY,
  DEFAULT_PROMOTION_SIGNIFICANCE_K,
  scoredTokenOverheadPct,
  type EvalGateCell,
  type EvalGateReport,
  type EvalGateRun,
  type GateDecision,
  type GateVerdict,
  type LiftGateOptions,
  type LiftPolicy,
  type PerTaskDelta,
  type TierEvidence,
} from "./types.js";
import { evaluateLearningEvidence } from "./learning-evidence.js";

// ─── Statistical Primitives ───────────────────────────────────────────────────

const INCONCLUSIVE_CELL_FRACTION = 0.2;

function mean(xs: readonly number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function maxOf(xs: readonly number[]): number {
  return xs.reduce((m, x) => (x > m ? x : m), 0);
}

/** Agresti-smoothed Bernoulli spread √(p̃(1−p̃)) with p̃ = (pn+1)/(n+2). */
function agrestiSpread(p: number, n: number): number {
  const clamped = Math.max(0, Math.min(1, p));
  const pTilde = (clamped * n + 1) / (n + 2);
  return Math.sqrt(pTilde * (1 - pTilde));
}

function agrestiStdErr(p: number, n: number): number {
  return agrestiSpread(p, n) / Math.sqrt(Math.max(1, n));
}

function isRunInconclusiveForMetric(run: EvalGateRun, metric: string): boolean {
  const d = run.dimensions.find((x) => x.dimension === metric);
  return d?.scoreState === "inconclusive";
}

function measuredRunsForMetric(
  runs: readonly EvalGateRun[],
  metric: string,
): readonly EvalGateRun[] {
  return runs.filter((r) => !isRunInconclusiveForMetric(r, metric));
}

function isCellInconclusive(cell: EvalGateCell, metric: string): boolean {
  if (cell.inconclusive !== undefined) return true;
  if (cell.runs.length === 0) return false;
  const inconclusiveCount = cell.runs.filter((r) => isRunInconclusiveForMetric(r, metric)).length;
  return inconclusiveCount / cell.runs.length > INCONCLUSIVE_CELL_FRACTION;
}

function metricScore(cell: EvalGateCell, metric: string): number | undefined {
  const stored = cell.meanScores.find((s) => s.dimension === metric)?.score;
  if (stored === undefined) return undefined;

  const contributions: number[] = [];
  let sawDimension = false;
  for (const run of cell.runs) {
    const d = run.dimensions.find((x) => x.dimension === metric);
    if (d === undefined) {
      contributions.push(0);
      continue;
    }
    sawDimension = true;
    if (d.scoreState === "inconclusive") continue;
    contributions.push(d.score);
  }
  if (!sawDimension) return stored;
  return contributions.length > 0 ? mean(contributions) : undefined;
}

function measuredCountOf(cell: EvalGateCell, metric: string): number {
  return measuredRunsForMetric(cell.runs, metric).length;
}

function cellStdErr(cell: EvalGateCell, metric: string): number {
  return agrestiStdErr(metricScore(cell, metric) ?? 0, measuredCountOf(cell, metric));
}

function pairedStdErrPp(perTask: readonly PerTaskDelta[]): number {
  const T = perTask.length;
  if (T === 0) return 0;
  const dBar = perTask.reduce((a, p) => a + p.dPp / 100, 0) / T;
  const within = Math.sqrt(perTask.reduce((a, p) => a + (p.sePp / 100) ** 2, 0)) / T;
  const between =
    T >= 2
      ? Math.sqrt(perTask.reduce((a, p) => a + (p.dPp / 100 - dBar) ** 2, 0) / (T - 1)) /
        Math.sqrt(T)
      : 0;
  return Math.max(within, between) * 100;
}

// ─── Tier Evidence Projection ─────────────────────────────────────────────────

function computeTierEvidence(
  tier: string,
  base: readonly EvalGateCell[],
  cand: readonly EvalGateCell[],
  policy: LiftPolicy,
  tokenFree: boolean,
): TierEvidence {
  const promotionK = policy.promotionSignificanceK ?? DEFAULT_PROMOTION_SIGNIFICANCE_K;

  const byTask = (rows: readonly EvalGateCell[]): Map<string, EvalGateCell> => {
    const m = new Map<string, EvalGateCell>();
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

  const inconclusive =
    pairs.length === 0 ||
    pairedCells.some((r) => isCellInconclusive(r, policy.metric)) ||
    pairedCells.some((r) => metricScore(r, policy.metric) === undefined);

  const perTask: PerTaskDelta[] = pairs.map(({ id, b, c }) => ({
    taskId: id,
    dPp: ((metricScore(c, policy.metric) ?? 0) - (metricScore(b, policy.metric) ?? 0)) * 100,
    sePp:
      Math.sqrt(
        cellStdErr(b, policy.metric) ** 2 + cellStdErr(c, policy.metric) ** 2,
      ) * 100,
  }));

  const baselineMetric = mean(pairedBase.map((r) => metricScore(r, policy.metric) ?? 0));
  const candidateMetric = mean(pairedCand.map((r) => metricScore(r, policy.metric) ?? 0));
  const liftPp = mean(perTask.map((p) => p.dPp));

  const baseTokens = mean(pairedBase.map((r) => r.meanTokens));
  const candTokens = mean(pairedCand.map((r) => r.meanTokens));
  const tokenOverheadPct =
    baseTokens === 0 ? 0 : ((candTokens - baseTokens) / baseTokens) * 100;

  const baseBilled = mean(pairedBase.map((r) => r.meanBilledTokens ?? r.meanTokens));
  const candBilled = mean(pairedCand.map((r) => r.meanBilledTokens ?? r.meanTokens));
  const billedTokenOverheadPct =
    baseBilled === 0 ? 0 : ((candBilled - baseBilled) / baseBilled) * 100;
  const billedTokenRatio = baseBilled === 0 ? 0 : candBilled / baseBilled;
  const candCacheRead = mean(pairedCand.map((r) => r.meanCacheReadTokens ?? 0));
  const cacheHitRate = candTokens === 0 ? 0 : candCacheRead / candTokens;

  const variance = maxOf(pairedCells.map((r) => r.variance));
  const stdErrPp = pairedStdErrPp(perTask);
  const noisePp = policy.significanceK * stdErrPp;
  const promotionNoisePp = promotionK * stdErrPp;

  const minRunsObserved =
    pairedCells.length === 0
      ? 0
      : Math.min(...pairedCells.map((r) => measuredCountOf(r, policy.metric)));
  const underpowered = minRunsObserved < policy.minRuns;

  const significant =
    !underpowered && (policy.significanceK <= 0 || Math.abs(liftPp) > noisePp);
  const promotable =
    !underpowered && (promotionK <= 0 || Math.abs(liftPp) > promotionNoisePp);

  const scoredOverheadPct =
    policy.tokenLeg === "raw" ? tokenOverheadPct : billedTokenOverheadPct;
  const costOk = tokenFree || scoredOverheadPct <= policy.maxTokenOverheadPct;

  const flatRegression =
    policy.maxRegressionPp !== undefined && liftPp < -policy.maxRegressionPp;
  const statisticalRegression =
    policy.significanceK > 0 && significant && liftPp < 0;
  const regresses =
    !inconclusive && !underpowered && (flatRegression || statisticalRegression);

  const passes =
    !inconclusive &&
    !underpowered &&
    !regresses &&
    (policy.minLiftPp <= 0 || promotable) &&
    liftPp >= policy.minLiftPp &&
    costOk;

  return {
    tier,
    baselineMetric,
    candidateMetric,
    liftPp,
    tokenOverheadPct,
    billedTokenOverheadPct,
    billedTokenRatio,
    cacheHitRate,
    variance,
    noisePp,
    promotionNoisePp,
    stdErrPp,
    perTask,
    unpairedTaskIds,
    minRunsObserved,
    underpowered,
    significant,
    inconclusive,
    passes,
    regresses,
    ...(tokenFree ? { tokenFree: true as const } : {}),
  };
}

/**
 * Project per-tier evidence rows comparing `baselineVariantId` against
 * `candidateVariantId` in a unified `EvalGateReport`.
 *
 * @param report - Unified C4 report
 * @param baselineVariantId - Baseline variant identifier
 * @param candidateVariantId - Candidate variant identifier
 * @param policy - Lift policy (defaults to `DEFAULT_LIFT_POLICY`)
 * @param options - Optional tier classification hooks
 * @returns Ordered per-tier evidence rows
 */
export function projectTierEvidence(
  report: EvalGateReport,
  baselineVariantId: string,
  candidateVariantId: string,
  policy: LiftPolicy = DEFAULT_LIFT_POLICY,
  options?: LiftGateOptions,
): readonly TierEvidence[] {
  const reports = report.taskReports ?? [];
  const tiers = Array.from(new Set(reports.map((r) => r.modelVariantId)));
  const evidence: TierEvidence[] = [];

  for (const tier of tiers) {
    const tokenFree = options?.isTokenFreeTier?.(tier) === true;
    const base = reports.filter(
      (r) => r.modelVariantId === tier && r.variantId === baselineVariantId,
    );
    const cand = reports.filter(
      (r) => r.modelVariantId === tier && r.variantId === candidateVariantId,
    );
    if (base.length === 0 || cand.length === 0) continue;
    evidence.push(computeTierEvidence(tier, base, cand, policy, tokenFree));
  }

  return evidence;
}

// ─── Verdict Evaluation ───────────────────────────────────────────────────────

function buildRationale(
  decision: GateDecision,
  aggregate: GateVerdict["aggregate"],
  partial: boolean,
  policy: LiftPolicy,
  anySignificant: boolean,
): string {
  const lift = aggregate.liftPp.toFixed(1);
  const tok = scoredTokenOverheadPct(aggregate, policy).toFixed(1);
  const base =
    `${decision.toUpperCase()} · ${aggregate.tiersCovered} tier(s) · ${lift}pp lift · ` +
    `${tok}% ${policy.tokenLeg} tok`;

  if (decision === "underpowered") {
    return `${base} — too few runs to resolve >=${policy.minLiftPp}pp; this is NOT evidence of no effect`;
  }
  if (decision === "reject") {
    return `${base} — a tier regresses on ${policy.metric}`;
  }
  if (decision === "default-on") {
    return `${base} — clears >=${policy.minLiftPp}pp & <=${policy.maxTokenOverheadPct}% on all tiers`;
  }
  if (partial) {
    return `${base} — inconclusive tier blocks promotion`;
  }
  if (!anySignificant) {
    return `${base} — within the noise floor; no measurable effect`;
  }
  return `${base} — below the promotion bar`;
}

/**
 * Evaluate the canonical C4 lift/regression gate over a unified `EvalGateReport`.
 * Pure and deterministic — never invokes an LLM.
 *
 * @param report - Unified C4 evaluation report (adapted from `EvalRun`s or loaded from JSON)
 * @param baselineVariantId - Variant identifier for the baseline arm
 * @param candidateVariantId - Variant identifier for the candidate arm
 * @param policy - Policy overrides (merged onto `DEFAULT_LIFT_POLICY`)
 * @param options - Optional tier classification hooks (e.g. token-free local tiers)
 * @returns Deterministic `GateVerdict` with per-tier evidence and rationale; carries
 *   `learningEvidence` only when `report.learningSplit` is present
 */
export function evaluateLiftGate(
  report: EvalGateReport,
  baselineVariantId: string,
  candidateVariantId: string,
  policy: Partial<LiftPolicy> = DEFAULT_LIFT_POLICY,
  options?: LiftGateOptions,
): GateVerdict {
  const resolvedPolicy: LiftPolicy = { ...DEFAULT_LIFT_POLICY, ...policy };
  const perTier = projectTierEvidence(
    report,
    baselineVariantId,
    candidateVariantId,
    resolvedPolicy,
    options,
  );

  const partial = perTier.some((t) => t.inconclusive);
  const tiersCovered = new Set(perTier.map((t) => t.tier)).size;
  const conclusive = perTier.filter((t) => !t.inconclusive);
  const aggregate = {
    liftPp: mean(conclusive.map((t) => t.liftPp)),
    tokenOverheadPct: mean(conclusive.map((t) => t.tokenOverheadPct)),
    billedTokenOverheadPct: mean(conclusive.map((t) => t.billedTokenOverheadPct)),
    tiersCovered,
  };

  let decision: GateDecision;
  if (perTier.some((t) => t.regresses)) {
    decision = "reject";
  } else if (perTier.some((t) => t.underpowered)) {
    decision = "underpowered";
  } else if (
    !partial &&
    tiersCovered >= resolvedPolicy.minTiers &&
    perTier.length > 0 &&
    perTier.every((t) => t.passes)
  ) {
    decision = "default-on";
  } else {
    decision = "opt-in";
  }

  return {
    decision,
    perTier,
    aggregate,
    partial,
    rationale: buildRationale(
      decision,
      aggregate,
      partial,
      resolvedPolicy,
      perTier.some((t) => t.significant),
    ),
    baselineVariantId,
    candidateVariantId,
    // Reads learner evidence only; it never feeds the decision above.
    ...(report.learningSplit !== undefined
      ? {
          learningEvidence: evaluateLearningEvidence(
            report,
            baselineVariantId,
            candidateVariantId,
            report.learningSplit,
            resolvedPolicy,
            options,
          ),
        }
      : {}),
  };
}
