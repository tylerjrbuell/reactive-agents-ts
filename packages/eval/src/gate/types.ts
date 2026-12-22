import { Schema } from "effect";
import { DimensionScoreSchema } from "../types/eval-result.js";

// ─── Gate Decisions & Policy ──────────────────────────────────────────────────

export const GateDecisionSchema = Schema.Literal(
  "default-on",
  "opt-in",
  "reject",
  "underpowered",
);

/**
 * Promotion/regression verdict emitted by the C4 lift gate.
 * - `default-on`: clears lift, cost, significance, and tier coverage bars.
 * - `opt-in`: no confirmed regression, but below promotion bar or partial.
 * - `reject`: confirmed regression on the target metric (CI must fail).
 * - `underpowered`: too few measured runs per cell to judge honestly.
 */
export type GateDecision = typeof GateDecisionSchema.Type;

export const TokenLegSchema = Schema.Literal("raw", "billed");

/** Which token metric the cost leg evaluates (`billed` is the default per 09 §2). */
export type TokenLeg = typeof TokenLegSchema.Type;

export const LiftPolicySchema = Schema.Struct({
  /** Dimension name evaluated by the gate (e.g. "accuracy", "overall", or a RunLedger dimension). */
  metric: Schema.String,
  /** Minimum lift in percentage points required for promotion (`default-on`). */
  minLiftPp: Schema.Number,
  /** Maximum tolerated token overhead percentage on paid tiers. */
  maxTokenOverheadPct: Schema.Number,
  /** Token leg scored by the cost check (`billed` = (input - cacheRead) + output; `raw` = total). */
  tokenLeg: TokenLegSchema,
  /** Minimum distinct model tiers required for `default-on`. */
  minTiers: Schema.Number,
  /** Exploratory significance z-multiplier (0 disables statistical significance gating). */
  significanceK: Schema.Number,
  /** Promotion significance z-multiplier (defaults to 1.96 when omitted; 0 disables). */
  promotionSignificanceK: Schema.optional(Schema.Number),
  /** Minimum measured runs per cell before a tier may be judged. */
  minRuns: Schema.Number,
  /**
   * Optional flat regression threshold in percentage points (e.g. `5` for BYO
   * single-run suites where statistical SE is wide). When set, any conclusive
   * tier with `liftPp < -maxRegressionPp` regresses immediately.
   */
  maxRegressionPp: Schema.optional(Schema.Number),
});

/** Policy governing lift-gate promotion and regression decisions. */
export type LiftPolicy = typeof LiftPolicySchema.Type;

/** Default promotion significance multiplier (95% band). */
export const DEFAULT_PROMOTION_SIGNIFICANCE_K = 1.96;

/**
 * Canonical cross-tier promotion policy (09-UNIFIED-PROGRAM §2):
 * >=3pp accuracy lift AND <=15% billed-token overhead across >=2 tiers,
 * n >= 3 measured runs per cell, 95% promotion significance band.
 */
export const DEFAULT_LIFT_POLICY: LiftPolicy = {
  metric: "accuracy",
  minLiftPp: 3,
  maxTokenOverheadPct: 15,
  tokenLeg: "billed",
  minTiers: 2,
  significanceK: 1,
  promotionSignificanceK: DEFAULT_PROMOTION_SIGNIFICANCE_K,
  minRuns: 3,
};

/**
 * Default policy for BYO user eval suites (`rax eval gate --baseline ... --candidate ...`
 * or `--suite ...`): 1 tier, n >= 1 run per case, 0pp minimum lift (parity passes),
 * 5pp regression rejection floor, and <=15% billed-token overhead.
 */
export const DEFAULT_BYO_GATE_POLICY: LiftPolicy = {
  metric: "overall",
  minLiftPp: 0,
  maxTokenOverheadPct: 15,
  tokenLeg: "billed",
  minTiers: 1,
  significanceK: 0,
  promotionSignificanceK: 0,
  minRuns: 1,
  maxRegressionPp: 5,
};

// ─── Unified C4 Report Shape ──────────────────────────────────────────────────

export const GateModelSchema = Schema.Struct({
  id: Schema.String,
  provider: Schema.String,
});

/** Model/provider descriptor recorded on a unified gate report. */
export type GateModel = typeof GateModelSchema.Type;

export const EvalGateRunDimensionSchema = Schema.Struct({
  dimension: Schema.String,
  score: Schema.Number,
  details: Schema.optional(Schema.String),
  evidence: Schema.optional(Schema.String),
  confidence: Schema.optional(Schema.Number),
  scoreState: Schema.optional(Schema.Literal("measured", "inconclusive")),
  inconclusiveReason: Schema.optional(Schema.String),
});
export type EvalGateRunDimension = typeof EvalGateRunDimensionSchema.Type;

export const EvalGateRunSchema = Schema.Struct({
  runIndex: Schema.Number,
  dimensions: Schema.Array(EvalGateRunDimensionSchema),
  tokensUsed: Schema.Number,
  billedTokens: Schema.optional(Schema.Number),
  cacheReadTokens: Schema.optional(Schema.Number),
  durationMs: Schema.Number,
  status: Schema.Literal("pass", "fail", "error"),
  endStatus: Schema.optional(Schema.String),
});

/** Single measured run inside an `EvalGateCell`. */
export type EvalGateRun = typeof EvalGateRunSchema.Type;

export const EvalGateCellSchema = Schema.Struct({
  taskId: Schema.String,
  modelVariantId: Schema.String,
  variantId: Schema.String,
  variantLabel: Schema.optional(Schema.String),
  runs: Schema.Array(EvalGateRunSchema),
  meanScores: Schema.Array(DimensionScoreSchema),
  variance: Schema.Number,
  meanTokens: Schema.Number,
  meanBilledTokens: Schema.optional(Schema.Number),
  meanCacheReadTokens: Schema.optional(Schema.Number),
  meanDurationMs: Schema.optional(Schema.Number),
  passRate: Schema.optional(Schema.Number),
  solveRate: Schema.optional(Schema.Number),
  inconclusive: Schema.optional(Schema.Unknown),
});

/**
 * One `(taskId × modelVariantId × variantId)` cell in the unified C4 report.
 * Structurally compatible with `@reactive-agents/benchmarks`'s `TaskVariantReport`.
 */
export type EvalGateCell = typeof EvalGateCellSchema.Type;

// ─── Learning Split (input) ───────────────────────────────────────────────────

export const LearningRoleSchema = Schema.Literal("target", "related", "held-out");

/**
 * Role of a task in a learner evaluation.
 * - `target`: a task of the failure class the learner saw (read as target repair).
 * - `related`: a task of a related failure class it did not see (related-failure transfer).
 * - `held-out`: a task it never saw, of any class (held-out net change; may be harm).
 */
export type LearningRole = typeof LearningRoleSchema.Type;

export const MatchedArmSchema = Schema.Struct({
  /** Variant identifier of the matched arm in the report. */
  variantId: Schema.String,
  /** Declared search/retry budget; must equal `candidateBudget` to count as matched. */
  budget: Schema.String,
  /** Attestation: the matched arm saw no failure traces. */
  noFailureTraces: Schema.Literal(true),
  /** Attestation: the matched arm used no learned artifacts. */
  noLearnedArtifacts: Schema.Literal(true),
});

/**
 * Matched arm: a control variant with the same search/retry budget as the
 * candidate and no failure traces or learned artifacts. Its gain over the
 * baseline is gain the learner gets without learning.
 */
export type MatchedArm = typeof MatchedArmSchema.Type;

export const LearningSplitSchema = Schema.Struct({
  /** Role per task id. Report tasks absent here are ignored by the learning-evidence block only. */
  taskRoles: Schema.Record({ key: Schema.String, value: LearningRoleSchema }),
  /** Declared search/retry budget of the candidate arm (e.g. `"maxIterations=10,retries=2"`). */
  candidateBudget: Schema.String,
  /** The matched arm; required for complete learning evidence. */
  matchedArm: Schema.optional(MatchedArmSchema),
  /** Where the partition came from (e.g. a pre-registration path); free text. */
  source: Schema.optional(Schema.String),
});

/**
 * Task partition for judging a learner: which tasks read target repair,
 * related-failure transfer and held-out net change, plus the matched arm.
 */
export type LearningSplit = typeof LearningSplitSchema.Type;

export const EvalGateReportSchema = Schema.Struct({
  schemaVersion: Schema.optional(Schema.Number),
  suiteId: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  generatedAt: Schema.optional(Schema.String),
  gitSha: Schema.optional(Schema.String),
  models: Schema.optional(Schema.Array(GateModelSchema)),
  taskReports: Schema.Array(EvalGateCellSchema),
  /** Optional learner task partition; when present the verdict carries `learningEvidence`. */
  learningSplit: Schema.optional(LearningSplitSchema),
});

/**
 * Unified C4 evaluation & lift-gate report shape shared across `@reactive-agents/eval`,
 * BYO `rax eval gate`, and benchmark `SessionReport` JSON artifacts.
 */
export type EvalGateReport = typeof EvalGateReportSchema.Type;

// ─── Verdict Schemas ──────────────────────────────────────────────────────────

export const PerTaskDeltaSchema = Schema.Struct({
  taskId: Schema.String,
  dPp: Schema.Number,
  sePp: Schema.Number,
});
export type PerTaskDelta = typeof PerTaskDeltaSchema.Type;

export const TierEvidenceSchema = Schema.Struct({
  tier: Schema.String,
  baselineMetric: Schema.Number,
  candidateMetric: Schema.Number,
  liftPp: Schema.Number,
  tokenOverheadPct: Schema.Number,
  billedTokenOverheadPct: Schema.Number,
  billedTokenRatio: Schema.Number,
  cacheHitRate: Schema.Number,
  variance: Schema.Number,
  noisePp: Schema.Number,
  promotionNoisePp: Schema.Number,
  stdErrPp: Schema.Number,
  perTask: Schema.Array(PerTaskDeltaSchema),
  unpairedTaskIds: Schema.Array(Schema.String),
  minRunsObserved: Schema.Number,
  underpowered: Schema.Boolean,
  significant: Schema.Boolean,
  inconclusive: Schema.Boolean,
  passes: Schema.Boolean,
  regresses: Schema.Boolean,
  tokenFree: Schema.optional(Schema.Literal(true)),
});

/** Per-tier comparison evidence produced by `evaluateLiftGate`. */
export type TierEvidence = typeof TierEvidenceSchema.Type;

export const GateAggregateSchema = Schema.Struct({
  liftPp: Schema.Number,
  tokenOverheadPct: Schema.Number,
  billedTokenOverheadPct: Schema.Number,
  tiersCovered: Schema.Number,
});
export type GateAggregate = typeof GateAggregateSchema.Type;

// ─── Learning Evidence (output) ───────────────────────────────────────────────

export const LearningSplitReadSchema = Schema.Struct({
  role: LearningRoleSchema,
  /** Sorted role tasks paired in baseline and candidate on at least one tier. */
  taskIds: Schema.Array(Schema.String),
  /** `false` when no paired task of this role exists, or every tier is inconclusive. */
  measured: Schema.Boolean,
  notMeasuredReason: Schema.optional(Schema.String),
  /** Candidate minus baseline, mean over conclusive tiers; `null` when not measured. */
  liftPp: Schema.NullOr(Schema.Number),
  /** Pooled `sqrt(sum tier stdErrPp^2) / nTiers` over conclusive tiers; `null` when not measured. */
  stdErrPp: Schema.NullOr(Schema.Number),
  /** Matched arm minus baseline on the same tasks and tiers; `null` when unavailable. */
  matchedLiftPp: Schema.NullOr(Schema.Number),
  /** `100 * matchedLiftPp / liftPp`, raw (not clipped); `null` with `matchedShareReason`. */
  matchedSharePct: Schema.NullOr(Schema.Number),
  matchedShareReason: Schema.optional(Schema.String),
  /** `liftPp - matchedLiftPp`; `null` when either side is unavailable. */
  learningAttributablePp: Schema.NullOr(Schema.Number),
  /**
   * Candidate-vs-baseline billed-token overhead (%) for this role's tasks: the mean
   * of tier `billedTokenOverheadPct` over the same conclusive tiers as `liftPp` (the
   * `evaluateLiftGate` aggregate rule). `null` when not measured; absent only on
   * entries written before this field existed. Reported only; no gate reads it.
   */
  billedTokenOverheadPct: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Candidate-vs-baseline tier evidence for this role's tasks, for audit. */
  perTier: Schema.Array(TierEvidenceSchema),
});

/** One role's read (target repair, related-failure transfer or held-out net change). */
export type LearningSplitRead = typeof LearningSplitReadSchema.Type;

export const LearningEvidenceMissingSchema = Schema.Literal(
  "target-repair",
  "related-transfer",
  "held-out-net-change",
  "matched-arm",
  "matched-arm-budget",
);

/** A part of the learning evidence that could not be read. */
export type LearningEvidenceMissing = typeof LearningEvidenceMissingSchema.Type;

export const LearningEvidenceSchema = Schema.Struct({
  targetRepair: LearningSplitReadSchema,
  relatedTransfer: LearningSplitReadSchema,
  heldOutNetChange: LearningSplitReadSchema,
  matchedArm: Schema.Struct({
    variantId: Schema.NullOr(Schema.String),
    /** Matched arm present and its declared budget equals the candidate budget. */
    budgetMatched: Schema.Boolean,
    /** Observed matched/candidate mean billed tokens over role tasks; reported only. */
    billedTokenRatio: Schema.NullOr(Schema.Number),
  }),
  /**
   * All three reads measured, matched arm present (declared and read on every
   * measured role's tasks and tiers) and budget matched.
   */
  complete: Schema.Boolean,
  /** Stable-order list of what is missing; empty when complete. */
  missing: Schema.Array(LearningEvidenceMissingSchema),
  source: Schema.optional(Schema.String),
});

/**
 * Learner evidence read from a report carrying a `learningSplit`. It reads
 * evidence only and never changes the gate decision.
 */
export type LearningEvidence = typeof LearningEvidenceSchema.Type;

export const GateVerdictSchema = Schema.Struct({
  decision: GateDecisionSchema,
  perTier: Schema.Array(TierEvidenceSchema),
  aggregate: GateAggregateSchema,
  partial: Schema.Boolean,
  rationale: Schema.String,
  baselineVariantId: Schema.String,
  candidateVariantId: Schema.String,
  /** Present only when the report carried a `learningSplit`. */
  learningEvidence: Schema.optional(LearningEvidenceSchema),
});

/** Full deterministic verdict produced by `evaluateLiftGate`. */
export type GateVerdict = typeof GateVerdictSchema.Type;

/** Optional runtime classification hooks passed to `evaluateLiftGate`. */
export interface LiftGateOptions {
  /** Return `true` for tiers whose tokens are free (e.g. local Ollama models). */
  readonly isTokenFreeTier?: (tier: string) => boolean;
}

// ─── Policy & Exit-Code Helpers ───────────────────────────────────────────────

/**
 * Return the token-overhead percentage scored under `policy.tokenLeg` (`raw` or `billed`).
 *
 * @param aggregate - Aggregate or tier evidence carrying both raw and billed legs
 * @param policy - Active lift policy
 * @returns Scored token overhead percentage
 */
export function scoredTokenOverheadPct(
  aggregate: Pick<GateAggregate, "tokenOverheadPct" | "billedTokenOverheadPct">,
  policy: LiftPolicy,
): number {
  return policy.tokenLeg === "raw"
    ? aggregate.tokenOverheadPct
    : aggregate.billedTokenOverheadPct;
}

/**
 * Map a gate verdict to a deterministic CLI/CI exit code.
 * - `2`: incomparable (`tiersCovered === 0`) or void (`activations === 0`)
 * - `1`: `reject`, or non-`default-on` when `strict` is enabled
 * - `0`: pass (`default-on`, or `opt-in` / `underpowered` when not strict)
 *
 * @param verdict - Gate verdict to map
 * @param activations - Optional candidate activation count (0 = void A/A run)
 * @param options - Set `{ strict: true }` to require `default-on` for exit 0
 * @returns Process exit code (`0`, `1`, or `2`)
 */
export function decideGateExitCode(
  verdict: Pick<GateVerdict, "decision" | "aggregate">,
  activations?: number,
  options?: { readonly strict?: boolean },
): number {
  if (verdict.aggregate.tiersCovered === 0 || activations === 0) return 2;
  if (verdict.decision === "reject") return 1;
  if (options?.strict === true && verdict.decision !== "default-on") return 1;
  return 0;
}
