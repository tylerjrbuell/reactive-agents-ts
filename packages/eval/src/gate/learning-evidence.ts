import { projectTierEvidence } from "./evaluate.js";
import {
  DEFAULT_LIFT_POLICY,
  type EvalGateReport,
  type LearningEvidence,
  type LearningEvidenceMissing,
  type LearningRole,
  type LearningSplit,
  type LearningSplitRead,
  type LiftGateOptions,
  type LiftPolicy,
  type TierEvidence,
} from "./types.js";

// Function declarations only: this module and evaluate.ts import each other, which
// is safe because nothing here runs at module load.

/** Shared inputs for one role read. */
interface ReadContext {
  readonly report: Pick<EvalGateReport, "taskReports">;
  readonly baselineVariantId: string;
  readonly candidateVariantId: string;
  readonly split: LearningSplit;
  readonly policy: LiftPolicy;
  readonly options: LiftGateOptions | undefined;
}

function tasksWithRoles(split: LearningSplit, roles: readonly LearningRole[]): ReadonlySet<string> {
  return new Set(
    Object.entries(split.taskRoles)
      .filter(([, role]) => roles.includes(role))
      .map(([taskId]) => taskId),
  );
}

function filterToTasks(
  report: Pick<EvalGateReport, "taskReports">,
  taskIds: ReadonlySet<string>,
): EvalGateReport {
  return { taskReports: report.taskReports.filter((c) => taskIds.has(c.taskId)) };
}

function pairedTaskIds(tier: TierEvidence): readonly string[] {
  return tier.perTask.map((p) => p.taskId).sort();
}

/** Mean tier lift; callers pass a non-empty list (an empty list is "not measured", never 0). */
function meanLiftPp(tiers: readonly TierEvidence[]): number {
  return tiers.reduce((a, t) => a + t.liftPp, 0) / tiers.length;
}

/** Mean tier billed-token overhead (%); callers pass a non-empty list. */
function meanBilledTokenOverheadPct(tiers: readonly TierEvidence[]): number {
  return tiers.reduce((a, t) => a + t.billedTokenOverheadPct, 0) / tiers.length;
}

/** Pooled `sqrt(sum tier stdErrPp^2) / nTiers`; callers pass a non-empty list. */
function pooledStdErrPp(tiers: readonly TierEvidence[]): number {
  return Math.sqrt(tiers.reduce((a, t) => a + t.stdErrPp ** 2, 0)) / tiers.length;
}

function notMeasured(
  role: LearningRole,
  reason: string,
  taskIds: readonly string[],
  perTier: readonly TierEvidence[],
): LearningSplitRead {
  return {
    role,
    taskIds,
    measured: false,
    notMeasuredReason: reason,
    liftPp: null,
    stdErrPp: null,
    matchedLiftPp: null,
    matchedSharePct: null,
    matchedShareReason: "not measured",
    learningAttributablePp: null,
    billedTokenOverheadPct: null,
    perTier,
  };
}

/**
 * Matched-arm lift over exactly the candidate's conclusive tiers and paired tasks.
 * Returns `null` when the matched arm does not cover them all, so the share never
 * divides numbers read from different tasks or tiers.
 */
function matchedLiftOnSameCells(
  roleReport: EvalGateReport,
  ctx: ReadContext,
  matchedVariantId: string,
  candidateTiers: readonly TierEvidence[],
): number | null {
  const matchedTiers = projectTierEvidence(
    roleReport,
    ctx.baselineVariantId,
    matchedVariantId,
    ctx.policy,
    ctx.options,
  );
  const byTier = new Map(matchedTiers.map((t) => [t.tier, t]));
  const rows: TierEvidence[] = [];
  for (const cand of candidateTiers) {
    const matched = byTier.get(cand.tier);
    if (matched === undefined || matched.inconclusive) return null;
    if (pairedTaskIds(matched).join("\u0000") !== pairedTaskIds(cand).join("\u0000")) return null;
    rows.push(matched);
  }
  return rows.length === 0 ? null : meanLiftPp(rows);
}

function shareOf(
  liftPp: number,
  stdErrPp: number,
  matchedLiftPp: number,
  policy: LiftPolicy,
): { readonly pct: number | null; readonly reason?: string } {
  if (liftPp <= 0) return { pct: null, reason: "candidate gain <= 0" };
  if (policy.significanceK > 0 && Math.abs(liftPp) <= policy.significanceK * stdErrPp) {
    return { pct: null, reason: "candidate gain within noise (|lift| <= significanceK*stdErr)" };
  }
  return { pct: (100 * matchedLiftPp) / liftPp };
}

function readRole(role: LearningRole, ctx: ReadContext): LearningSplitRead {
  const roleReport = filterToTasks(ctx.report, tasksWithRoles(ctx.split, [role]));
  if (roleReport.taskReports.length === 0) {
    return notMeasured(role, `no tasks with role ${role} in the report`, [], []);
  }

  const perTier = projectTierEvidence(
    roleReport,
    ctx.baselineVariantId,
    ctx.candidateVariantId,
    ctx.policy,
    ctx.options,
  );
  const taskIds = [...new Set(perTier.flatMap(pairedTaskIds))].sort();
  if (taskIds.length === 0) {
    return notMeasured(role, `no ${role} task has both baseline and candidate cells`, [], perTier);
  }
  const conclusive = perTier.filter((t) => !t.inconclusive);
  if (conclusive.length === 0) {
    return notMeasured(role, `every tier is inconclusive for ${role} tasks`, taskIds, perTier);
  }

  const liftPp = meanLiftPp(conclusive);
  const stdErrPp = pooledStdErrPp(conclusive);
  const billedTokenOverheadPct = meanBilledTokenOverheadPct(conclusive);
  const base = { role, taskIds, measured: true, liftPp, stdErrPp, billedTokenOverheadPct, perTier };

  const matchedArm = ctx.split.matchedArm;
  if (matchedArm === undefined) {
    return {
      ...base,
      matchedLiftPp: null,
      matchedSharePct: null,
      matchedShareReason: "no matched arm",
      learningAttributablePp: null,
    };
  }
  const matchedLiftPp = matchedLiftOnSameCells(roleReport, ctx, matchedArm.variantId, conclusive);
  if (matchedLiftPp === null) {
    return {
      ...base,
      matchedLiftPp: null,
      matchedSharePct: null,
      matchedShareReason: "matched arm does not cover the same tasks and tiers",
      learningAttributablePp: null,
    };
  }
  const share = shareOf(liftPp, stdErrPp, matchedLiftPp, ctx.policy);
  return {
    ...base,
    matchedLiftPp,
    matchedSharePct: share.pct,
    ...(share.reason !== undefined ? { matchedShareReason: share.reason } : {}),
    learningAttributablePp: liftPp - matchedLiftPp,
  };
}

/** Observed matched/candidate mean billed tokens over all role tasks; reported only. */
function matchedBilledTokenRatio(ctx: ReadContext, matchedVariantId: string): number | null {
  const roleReport = filterToTasks(
    ctx.report,
    tasksWithRoles(ctx.split, ["target", "related", "held-out"]),
  );
  // Candidate as the "baseline" side, so each tier's billedTokenRatio is matched/candidate.
  const tiers = projectTierEvidence(
    roleReport,
    ctx.candidateVariantId,
    matchedVariantId,
    ctx.policy,
    ctx.options,
  ).filter((t) => t.perTask.length > 0 && t.billedTokenRatio > 0);
  if (tiers.length === 0) return null;
  return tiers.reduce((a, t) => a + t.billedTokenRatio, 0) / tiers.length;
}

/**
 * Read learner evidence from a report: target repair, related-failure transfer and
 * held-out net change, each against the matched arm (same search/retry budget, no
 * failure traces or learned artifacts). Reuses `projectTierEvidence` per role on the
 * report filtered to that role's tasks, so the statistics match the lift gate.
 *
 * Pure and deterministic. It makes no lift claim: a role that cannot be read is
 * `measured: false` with nulls and a reason, never 0. Tasks without a role in
 * `split.taskRoles` are ignored here (they still count in the normal gate).
 *
 * @param report - Report or any `{ taskReports }` shape (e.g. a benchmarks `SessionReport`)
 * @param baselineVariantId - Baseline variant identifier
 * @param candidateVariantId - Candidate (learner) variant identifier
 * @param split - Task roles, candidate budget and the matched arm
 * @param policy - Lift policy (merged onto `DEFAULT_LIFT_POLICY`); `significanceK` sets the share noise rule
 * @param options - Optional tier classification hooks
 * @returns Learning evidence with three role reads and the matched-arm summary
 */
export function evaluateLearningEvidence(
  report: Pick<EvalGateReport, "taskReports">,
  baselineVariantId: string,
  candidateVariantId: string,
  split: LearningSplit,
  policy: Partial<LiftPolicy> = DEFAULT_LIFT_POLICY,
  options?: LiftGateOptions,
): LearningEvidence {
  const ctx: ReadContext = {
    report,
    baselineVariantId,
    candidateVariantId,
    split,
    policy: { ...DEFAULT_LIFT_POLICY, ...policy },
    options,
  };
  const targetRepair = readRole("target", ctx);
  const relatedTransfer = readRole("related", ctx);
  const heldOutNetChange = readRole("held-out", ctx);

  const arm = split.matchedArm;
  const budgetMatched = arm !== undefined && arm.budget === split.candidateBudget;
  const reads = [targetRepair, relatedTransfer, heldOutNetChange];
  // A declared matched arm counts as present only when it was read on every measured
  // role's tasks and tiers; a mistyped or partial arm must not make the evidence complete.
  const armPresent =
    arm !== undefined && reads.every((r) => !r.measured || r.matchedLiftPp !== null);

  const missing: LearningEvidenceMissing[] = [];
  if (!targetRepair.measured) missing.push("target-repair");
  if (!relatedTransfer.measured) missing.push("related-transfer");
  if (!heldOutNetChange.measured) missing.push("held-out-net-change");
  if (!armPresent) missing.push("matched-arm");
  if (arm !== undefined && !budgetMatched) missing.push("matched-arm-budget");

  return {
    targetRepair,
    relatedTransfer,
    heldOutNetChange,
    matchedArm: {
      variantId: arm?.variantId ?? null,
      budgetMatched,
      billedTokenRatio: arm === undefined ? null : matchedBilledTokenRatio(ctx, arm.variantId),
    },
    complete: missing.length === 0,
    missing,
    ...(split.source !== undefined ? { source: split.source } : {}),
  };
}
