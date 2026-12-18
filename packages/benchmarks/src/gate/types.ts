// File: src/gate/types.ts
// Lift-gate verdict types (canonical evaluation system, layer Lg).
import type { LearningEvidence, LearningSplit } from "@reactive-agents/eval";
import type { QualityDimension, SessionReport } from "../types.js";

/**
 * What the lift gate reads from a report: its cells, plus an optional learner
 * task partition. A full `SessionReport` is one; so is a hand-built
 * `{ taskReports, learningSplit }` re-score (`learning-evidence-rescore.ts`).
 */
export interface LiftGateReport {
  readonly taskReports?: SessionReport["taskReports"];
  /**
   * Learner task partition (target / related / held-out roles, candidate
   * budget, matched arm). When present the verdict carries `learningEvidence`,
   * read by `@reactive-agents/eval`'s `evaluateLearningEvidence`. Never changes
   * the decision.
   */
  readonly learningSplit?: LearningSplit;
}

/**
 * `underpowered` is NOT a synonym for "no effect". It means the comparison did
 * not carry enough samples to distinguish an effect from noise at the policy's
 * `minLiftPp`. Before it existed, an under-sampled run silently reported
 * `opt-in` ("we looked, nothing there") or — at n=1, where the old stddev noise
 * bar collapsed to 0pp — `default-on` ("noise promoted to law").
 */
export type GateDecision = "default-on" | "opt-in" | "reject" | "underpowered";

/**
 * Task class for the per-task-class lift gate (audit 06 — the long-horizon
 * anti-gathering disease). A candidate mechanism is judged against a
 * class-appropriate cost rule:
 *
 * - `short` — the historical rule: token overhead ≤ `maxTokenOverheadPct`.
 * - `long-horizon` — cost-per-verified-deliverable (tokens ÷ deliverable-check
 *   pass-rate) replaces the raw-token cap. Long-horizon gathering legitimately
 *   spends many more tokens; the gate rewards deliverable-completion per token
 *   and refuses to penalize raw token growth that actually banks deliverables.
 */
export type TaskClass = "short" | "long-horizon";

/**
 * Optional inputs threaded into the gate so it can classify each task WITHOUT
 * the report shape carrying task metadata. The caller (which already holds the
 * `BenchmarkTask[]`) passes minimal task descriptors; the gate derives the
 * class from the `horizon:long` tag — no task IDs are hardcoded here.
 */
export interface LiftGateOptions {
  /**
   * Minimal task descriptors keyed by `id`. A task whose `tags` include the
   * long-horizon discriminator tag is classified `long-horizon`; every other
   * task (and any report whose `taskId` is absent from this list) is `short`.
   * When omitted, EVERY task is `short` → the gate is byte-identical to the
   * pre-amendment behavior.
   */
  readonly tasks?: ReadonlyArray<{
    readonly id: string;
    readonly tags?: ReadonlyArray<string>;
  }>;
  /**
   * Tiers whose tokens cost nothing (local models). On such a tier the cost
   * leg is still computed and reported, but it never blocks a pass: accuracy
   * and reliability decide (owner ruling 2026-11-06, "tokens are free on local
   * models; still strive for efficiency"). Paid tiers keep the full cost rule.
   * When omitted, every tier is paid, i.e. the pre-ruling behavior.
   */
  readonly isTokenFreeTier?: (tier: string) => boolean;
}

/** A per-class sub-verdict, exposed on `GateVerdict.byClass` when classes split. */
export interface ClassVerdict {
  readonly taskClass: TaskClass;
  readonly decision: GateDecision;
  readonly perTier: readonly TierEvidence[];
  readonly aggregate: {
    readonly liftPp: number;
    /** Mean RAW token overhead across conclusive tiers. Always reported. */
    readonly tokenOverheadPct: number;
    /**
     * Mean BILLED token overhead across conclusive tiers. Always reported.
     * `policy.tokenLeg` decides which of the two the verdict was scored on;
     * receipts and the rationale print the SCORED one, labeled.
     */
    readonly billedTokenOverheadPct: number;
    readonly tiersCovered: number;
  };
  readonly partial: boolean;
}

/** The codified project lift rule. */
export interface LiftPolicy {
  /** The success metric dimension (must be present in each variant's meanScores). */
  readonly metric: QualityDimension;
  /** Minimum aggregate lift in percentage POINTS to promote. */
  readonly minLiftPp: number;
  /** Maximum tolerated token overhead, percent. */
  readonly maxTokenOverheadPct: number;
  /**
   * Which token figure the cost leg scores (2026-08-24 amendment §4).
   *
   * "billed" — `(input - cacheRead) + output`. The default. Raw tokens stopped
   *            tracking cost when prompt caching shipped: a cached prefix read
   *            is billed at roughly a tenth of a fresh one, so the raw leg
   *            penalised the only mechanism that caches by construction
   *            (RA_STABLE_TOOL_SURFACE: +33.3% raw tokens, -4.4% money).
   * "raw"    — pre-amendment behavior. Retained so an archived report can be
   *            re-scored under the rule that was in force when it was produced.
   *
   * The leg stays denominated in TOKENS in both cases. USD was considered and
   * rejected: it imports vendor pricing into a gate that must stay comparable
   * across providers and across time.
   */
  readonly tokenLeg: "raw" | "billed";
  /** Minimum distinct model tiers that must be covered by both variants. */
  readonly minTiers: number;
  /**
   * Significance multiplier: |liftPp| must exceed `significanceK × standardError
   * (×100)` to count. The standard error is of the DIFFERENCE of the two arms'
   * means, so this is a z-multiplier: 1 ≈ 68%, 1.96 ≈ 95%.
   *
   * NOTE: this used to multiply a standard DEVIATION, which is not an
   * uncertainty about a mean — it never shrank with n, and collapsed to exactly
   * 0 at n=1. See `gate-significance.test.ts`.
   */
  readonly significanceK: number;
  /**
   * Significance multiplier for the PROMOTION path (a tier's `passes`, hence
   * `default-on`). Defaults to 1.96 (95%) when omitted. `significanceK`
   * (default 1 ≈ 68%) keeps the exploratory read — the `significant` flag,
   * `regresses`, and the rationale text — so a 1σ regression still rejects and
   * a 1σ effect still shows up as "we saw something", but PROMOTING a
   * mechanism to default-on demands the 95% band. A 68% band promotes a coin
   * flip roughly one time in three (instrument audit 2026-07-10).
   */
  readonly promotionSignificanceK?: number;
  /**
   * Minimum runs per cell before a tier may be judged at all. Below this the
   * tier is `underpowered` and can neither pass nor regress — "we did not look
   * hard enough" is reported as itself, not as "no effect".
   */
  readonly minRuns: number;
  /**
   * Run-status regression guard (2026-11-13). A tier REGRESSES, regardless of
   * accuracy lift, when the candidate's non-success run-status rate
   * (`run-completed.status !== "success"`) exceeds the baseline's by at least
   * this many percentage points AND by at least `minStatusRegressionRuns`
   * runs. Default: {@link DEFAULT_STATUS_REGRESSION_PP}. Only runs that carry
   * `RunScore.endStatus` count; reports without it are unaffected.
   */
  readonly maxStatusRegressionPp?: number;
  /** Excess non-success runs (over the baseline rate) the guard needs. Default {@link DEFAULT_STATUS_REGRESSION_RUNS}. */
  readonly minStatusRegressionRuns?: number;
  /**
   * Per-task status read (same guard, finer granularity). A task regresses when
   * its candidate non-success rate is at least this fraction AND exceeds that
   * task's OWN baseline rate by at least this fraction (so a task already
   * non-success at base, e.g. an abstention task, never trips). One regressed
   * task rejects the tier, independent of the pooled rate. Default
   * {@link DEFAULT_TASK_STATUS_REGRESSION_RATE}.
   */
  readonly taskStatusRegressionRate?: number;
  /** Runs per arm a task needs before the per-task read speaks. Default {@link DEFAULT_TASK_STATUS_MIN_RUNS}. */
  readonly minTaskStatusRuns?: number;
  /**
   * Per-task accuracy veto (2026-12-01). Family-wise alpha for the Holm-adjusted
   * per-task Fisher exact test. Default {@link DEFAULT_TASK_REGRESSION_ALPHA}.
   * See {@link DEFAULT_TASK_REGRESSION_ALPHA} for the full rule.
   */
  readonly taskRegressionAlpha?: number;
  /** Minimum solved-rate drop, in points, the veto needs. Default {@link DEFAULT_TASK_REGRESSION_MIN_DROP_PP}. */
  readonly minTaskRegressionDropPp?: number;
  /** Measured runs per arm a task needs before it may veto. Default {@link DEFAULT_TASK_REGRESSION_MIN_RUNS}. */
  readonly minTaskRegressionRuns?: number;
}

/**
 * Per-task regression veto, pre-registered 2026-12-01 (finding F2 of the D1
 * tool-schema-allocator A/B, `d796d6f86`). The tier-mean rules diluted a
 * task-class collapse: `csf-update` went 10/10 -> 0/10 on gpt-4o-mini and the
 * gate said OPT-IN because the tier mean was inside its noise band.
 *
 * The rule. A task on a tier VETOES the candidate (that tier `regresses`, the
 * verdict is `reject`, the receipt names the task) when ALL hold:
 *
 * 1. Both arms of the task carry at least {@link DEFAULT_TASK_REGRESSION_MIN_RUNS}
 *    MEASURED runs, and the tier is not accuracy-inconclusive.
 * 2. The candidate's solved rate is below the baseline's by at least
 *    {@link DEFAULT_TASK_REGRESSION_MIN_DROP_PP} points.
 * 3. Its two-sided Fisher exact p on solved/measured counts, Holm-adjusted over
 *    the WHOLE verdict's family (every eligible task on every tier, gains and
 *    losses alike), is below {@link DEFAULT_TASK_REGRESSION_ALPHA}.
 *
 * Why these numbers. The family-wise Holm adjustment bounds the chance that a
 * no-effect candidate is vetoed by noise to alpha per verdict; an unadjusted
 * per-task test over a 12-task x 2-tier suite would veto a null candidate
 * roughly one time in four. The minimum n of 5 per arm: below it no table can
 * survive a family of 2 (the most extreme 4/4 -> 0/4 has p = 0.029), so a
 * smaller floor would only admit cells that cannot speak. The 30pp drop floor
 * keeps a very large n from vetoing a trivially small, real drop.
 */
export const DEFAULT_TASK_REGRESSION_ALPHA = 0.05;
export const DEFAULT_TASK_REGRESSION_MIN_DROP_PP = 30;
export const DEFAULT_TASK_REGRESSION_MIN_RUNS = 5;

/**
 * Status-regression thresholds, pre-declared (2026-11-13) after 795a51884
 * ended 12/12 H3 runs `status=failure` at accuracy 1.00 and the accuracy-only
 * gate returned UNDERPOWERED. Conservative on purpose: 25pp clears the
 * Bernoulli noise of a small cell and 2 excess runs rules out a single flake.
 * The single home of these numbers; `LiftPolicy` overrides them per call.
 */
export const DEFAULT_STATUS_REGRESSION_PP = 25;
export const DEFAULT_STATUS_REGRESSION_RUNS = 2;

/**
 * Per-task status thresholds (2026-11-13). The pooled read above dilutes: on
 * the full 12-task H3 suite two tasks went 0/3 -> 3/3 `failure` on both tiers
 * while the pooled delta was +8..+22pp (< 25pp) and the guard stayed silent.
 * 0.67 = "all or nearly all runs" (3/3 at k=3, 4/5 at k=5, 2/3 is not enough);
 * k >= 3 keeps one flaky run from deciding a task. The baseline is compared
 * per task, so tasks where non-success is correct stay quiet.
 */
export const DEFAULT_TASK_STATUS_REGRESSION_RATE = 0.67;
export const DEFAULT_TASK_STATUS_MIN_RUNS = 3;

export const DEFAULT_LIFT_POLICY: LiftPolicy = {
  metric: "accuracy",
  minLiftPp: 3,
  maxTokenOverheadPct: 15,
  tokenLeg: "billed",
  minTiers: 2,
  significanceK: 1,
  promotionSignificanceK: 1.96,
  minRuns: 3,
};

/** The promotion band used when a policy omits `promotionSignificanceK`. */
export const DEFAULT_PROMOTION_SIGNIFICANCE_K = 1.96;

/** Per-model-tier evidence: baseline vs candidate on the success metric. */
export interface TierEvidence {
  /** The model variant id this evidence is for (a measurement tier). */
  readonly tier: string;
  /** Baseline variant mean score on `metric`, 0..1. */
  readonly baselineMetric: number;
  /** Candidate variant mean score on `metric`, 0..1. */
  readonly candidateMetric: number;
  /** (candidate − baseline) × 100, in points. */
  readonly liftPp: number;
  /** (candidateTokens − baselineTokens) / baselineTokens × 100. */
  readonly tokenOverheadPct: number;
  /** (candidateBilled − baselineBilled) / baselineBilled × 100. Scored by default. */
  readonly billedTokenOverheadPct: number;
  /** Candidate `meanCacheReadTokens / meanTokens`, 0..1. 0 when unreported. */
  readonly cacheHitRate: number;
  /**
   * Max stddev (0..1 score units) across the cells for this tier. RETAINED for
   * receipts/back-compat only — it is NOT the noise floor any more, because a
   * standard deviation does not shrink with n. Use `noisePp`.
   */
  readonly variance: number;
  /** The EXPLORATORY significance bar in points: `significanceK × SE(D̄) × 100`. */
  readonly noisePp: number;
  /**
   * The PROMOTION bar in points: `promotionSignificanceK × SE(D̄) × 100`.
   * `passes` (and therefore `default-on`) requires |liftPp| to clear THIS bar;
   * `noisePp` only feeds the exploratory `significant` flag.
   */
  readonly promotionNoisePp: number;
  /**
   * Standard error of the PAIRED per-task mean difference D̄, in points:
   * max( √(Σ se_t²)/T , sd(d_t)/√T ) — the within-cell term and the
   * between-task clustered term, whichever is LARGER. Two tasks that disagree
   * hard about an effect are evidence of heterogeneity, not of precision.
   */
  readonly stdErrPp: number;
  /**
   * The paired per-task differences this tier's estimate is built from
   * (arXiv:2411.00640): d_t = p̂_cand,t − p̂_base,t in points, with
   * se_t = √(se_base,t² + se_cand,t²). `liftPp` is the mean of `dPp`.
   */
  readonly perTask: ReadonlyArray<{
    readonly taskId: string;
    readonly dPp: number;
    readonly sePp: number;
  }>;
  /**
   * Tasks measured in exactly ONE arm (e.g. errored in the other). EXCLUDED
   * from the paired estimate — comparing arms over different task sets makes
   * the lift an artifact of composition — and reported here so the exclusion
   * is never silent.
   */
  readonly unpairedTaskIds: ReadonlyArray<string>;
  /**
   * pass^8 reliability comparison (tau-bench), present ONLY when every paired
   * cell in BOTH arms carries n ≥ 8. `nonRegression` = candidate pass^8 ≥
   * baseline pass^8 − 1pp; when false the tier cannot pass (a mean lift that
   * guts run-to-run consistency is not a win). Absent → noted as
   * "passK: underpowered" in the receipt and NEVER blocks.
   */
  readonly passK?: {
    readonly k: number;
    readonly baseline: number;
    readonly candidate: number;
    readonly nonRegression: boolean;
  };
  /**
   * Candidate mean billed tokens per run / baseline's (1.0 = equal). Reported
   * beside the status read so a cost blow-up is visible; 0 when the baseline
   * billed nothing. The scored leg is still `billedTokenOverheadPct`.
   */
  readonly billedTokenRatio: number;
  /**
   * Run-end status read (`run-completed.status`), present ONLY when both arms
   * have runs carrying `RunScore.endStatus`. Accuracy cannot see a run that
   * answers correctly and is then ended as `failure`.
   */
  readonly runStatus?: {
    readonly baselineRuns: number;
    readonly candidateRuns: number;
    readonly baselineNonSuccess: number;
    readonly candidateNonSuccess: number;
    /** Candidate non-success rate minus baseline's, in points. */
    readonly deltaPp: number;
    /** Candidate non-success runs above what the baseline rate predicts. */
    readonly excessRuns: number;
  };
  /** Tasks the per-task status read flagged (0/k -> ~k/k non-success); empty when none. Absent without `endStatus`. */
  readonly taskStatusRegressions?: readonly {
    readonly taskId: string;
    readonly baselineNonSuccess: number;
    readonly baselineRuns: number;
    readonly candidateNonSuccess: number;
    readonly candidateRuns: number;
  }[];
  /** The status guard fired (pooled OR per-task): this tier regresses on run status whatever its accuracy says. */
  readonly statusRegresses: boolean;
  /** Fewest runs observed in any contributing cell of this tier. */
  readonly minRunsObserved: number;
  /** `minRunsObserved < policy.minRuns` → this tier cannot pass OR regress. */
  readonly underpowered: boolean;
  /**
   * Runs PER CELL (per task, per arm) needed for 80% power to resolve
   * `policy.minLiftPp` on the mean of this tier's T paired tasks at the
   * observed spread. Printed on every receipt beside `minRunsObserved`.
   */
  readonly runsNeeded: number;
  /**
   * Exact small-sample reads, ADDITIVE evidence only (no decision reads them,
   * so the v1 `decision` is unchanged). Per task, a two-sided Fisher exact p on
   * solved/measured counts; tier-wide, an exact McNemar over run-index-paired
   * outcomes (b = candidate solved & baseline not, c = the reverse). The
   * pairing is nominal (interleaved arms), not seed-paired. Absent when the
   * tier has no paired task.
   */
  readonly exact?: {
    readonly perTask: ReadonlyArray<{
      readonly taskId: string;
      readonly baselineSolved: number;
      readonly baselineRuns: number;
      readonly candidateSolved: number;
      readonly candidateRuns: number;
      readonly fisherP: number;
    }>;
    readonly mcnemar: { readonly pairs: number; readonly b: number; readonly c: number; readonly p: number };
  };
  /**
   * Tasks that tripped the per-task accuracy veto (see
   * {@link DEFAULT_TASK_REGRESSION_ALPHA}). Present only when non-empty; any
   * entry makes this tier `regresses` (and not `passes`) whatever its mean says.
   */
  readonly taskRegressions?: ReadonlyArray<{
    readonly taskId: string;
    readonly baselineSolved: number;
    readonly baselineRuns: number;
    readonly candidateSolved: number;
    readonly candidateRuns: number;
    /** Solved-rate drop, candidate below baseline, in points (positive). */
    readonly dropPp: number;
    readonly fisherP: number;
    /** `fisherP` Holm-adjusted over the verdict's whole eligible family. */
    readonly holmP: number;
  }>;
  /** |liftPp| exceeds the noise floor. */
  readonly significant: boolean;
  /** A cell was preflight-violated or the metric was missing → cannot judge this tier. */
  readonly inconclusive: boolean;
  /** This tier meets the bar (lift ≥ min, overhead ≤ max, significant, not inconclusive). */
  readonly passes: boolean;
  /** This tier significantly regresses: significant negative lift, a status regression, or a per-task veto (`taskRegressions`). */
  readonly regresses: boolean;
  /**
   * The task class this evidence row was judged under. OMITTED on `short` rows
   * so the pre-amendment output is structurally identical; set to
   * `"long-horizon"` only on rows that took the cost-per-verified-deliverable
   * path.
   */
  readonly taskClass?: TaskClass;
  /**
   * Candidate cost-per-verified-deliverable = candidate mean tokens ÷ candidate
   * deliverable-check pass-rate (the partial-credit metric score, 0..1). Present
   * ONLY on `long-horizon` rows. `Infinity` when the candidate banked zero
   * verified deliverables — an explicit FAIL (no lift banked on zero delivery).
   */
  readonly costPerDeliverable?: number;
  /**
   * Set (true) only on a tier the caller marked token-free
   * (`LiftGateOptions.isTokenFreeTier`): its cost leg was reported but did not
   * gate the pass. Omitted otherwise, so paid-tier output is unchanged.
   */
  readonly tokenFree?: true;
}

export interface GateVerdict {
  readonly decision: GateDecision;
  readonly perTier: readonly TierEvidence[];
  readonly aggregate: {
    readonly liftPp: number;
    /** Mean RAW token overhead across conclusive tiers. Always reported. */
    readonly tokenOverheadPct: number;
    /**
     * Mean BILLED token overhead across conclusive tiers. Always reported.
     * `policy.tokenLeg` decides which of the two the verdict was scored on;
     * receipts and the rationale print the SCORED one, labeled.
     */
    readonly billedTokenOverheadPct: number;
    readonly tiersCovered: number;
  };
  /** True if any covered tier is inconclusive — blocks `default-on`. */
  readonly partial: boolean;
  /** Human-readable one-line receipt summary. */
  readonly rationale: string;
  readonly baselineVariantId: string;
  readonly candidateVariantId: string;
  /**
   * Per-task-class breakdown. Present ONLY when a long-horizon classification
   * was supplied AND the covered tasks actually span the long-horizon class —
   * otherwise omitted, keeping the verdict byte-identical to today. Each entry
   * is the class judged in isolation (long-horizon on cost-per-verified-
   * deliverable; short on the historical token-overhead rule).
   */
  readonly byClass?: readonly ClassVerdict[];
  /**
   * Learner evidence (target repair, related-failure transfer, held-out net
   * change against a matched arm). Present ONLY when the report carried a
   * `learningSplit`; otherwise omitted, so the verdict is byte-identical.
   * It reads evidence and never changes `decision`.
   */
  readonly learningEvidence?: LearningEvidence;
}

/**
 * The token-overhead figure a verdict was actually SCORED on — raw or billed
 * per `policy.tokenLeg`. Receipts and rationales must surface THIS number:
 * printing the raw leg while deciding on the billed one makes the headline
 * disagree with the decision, with nothing on the page to say so.
 */
export function scoredTokenOverheadPct(
  aggregate: Pick<GateVerdict["aggregate"], "tokenOverheadPct" | "billedTokenOverheadPct">,
  policy: LiftPolicy,
): number {
  return policy.tokenLeg === "raw"
    ? aggregate.tokenOverheadPct
    : aggregate.billedTokenOverheadPct;
}
