/**
 * C5-safe Arc 3 Governed Delegation foundation.
 *
 * Pure, side-effect-free primitives and `Effect.Schema` contracts for bounded
 * parent-to-child delegation:
 *
 * 1. **Carved-out child budget allocator** ({@link carveChildBudget}):
 *    enforces `childBudget <= parentRemainingBudget` across tokens, USD cost,
 *    and iterations, failing closed when the parent remaining allowance is zero,
 *    when the child requests more than remains, or when the child omits a
 *    dimension that the parent bounds.
 * 2. **Monotonic policy narrowing** ({@link narrowDelegationPolicy}):
 *    guarantees `child ⊆ parent` for tool allow/deny lists, access level
 *    (reusing {@link tightenAccess}), and egress flags. Compatible with
 *    {@link SubAgentToolPolicy} and {@link toolPolicyGate}.
 * 3. **Typed contracts and receipt verification** ({@link DelegationBriefSchema},
 *    {@link DelegationReportSchema}, {@link verifyChildDelegationReceipt}):
 *    reuses the C5 {@link RunAssessmentContract} and {@link ModalityArtifactSchema}
 *    so parents reconcile child self-reports against ledger/receipt evidence
 *    instead of blindly trusting child status claims.
 */
import { Schema } from "effect";
import {
  ModalityArtifactSchema,
  type RunAssessmentContract,
  type RunAssessmentOutcome,
  type RunAssessmentVerdict,
} from "@reactive-agents/core";
import { narrowApprovalPosture } from "@reactive-agents/tools";
import { tightenAccess } from "./sub-agent-access.js";

/** Egress permission flags for a delegated child. */
export const DelegationEgressPolicySchema = Schema.Struct({
  /** Whether the child may perform outbound network requests. */
  allowNetwork: Schema.Boolean,
  /** Whether the child may write files to disk. */
  allowFileWrite: Schema.Boolean,
  /** Whether the child may execute shell commands. */
  allowShell: Schema.Boolean,
});
/** Egress permission flags type. */
export type DelegationEgressPolicy = typeof DelegationEgressPolicySchema.Type;

/**
 * Tool and egress policy carried on a {@link DelegationBrief}.
 * Structurally compatible with {@link SubAgentToolPolicy} so it passes directly
 * into {@link toolPolicyGate}.
 */
export const DelegationToolPolicySchema = Schema.Struct({
  /** Permitted tools (intersected when narrowed). Empty array allows no tools. */
  allow: Schema.optional(Schema.Array(Schema.String)),
  /** Forbidden tools (unioned when narrowed; always wins over `allow`). */
  deny: Schema.optional(Schema.Array(Schema.String)),
  /** Access level (`"read-only"` can never be widened back to `"inherit"`). */
  access: Schema.optional(Schema.Literal("inherit", "read-only")),
  /** Optional egress flags (only allowed to become stricter). */
  egress: Schema.optional(DelegationEgressPolicySchema),
  /**
   * Approval posture (ordered most restrictive to most permissive). When
   * narrowed, the child can never exceed the parent's posture.
   */
  posture: Schema.optional(
    Schema.Literal("read-only", "require-approval", "edits-only", "auto", "answer-for-me"),
  ),
});
/** Tool and egress policy type. */
export type DelegationToolPolicy = typeof DelegationToolPolicySchema.Type;

/** Resource budget ceiling for a parent remaining pool or a child allocation. */
export const DelegationBudgetSchema = Schema.Struct({
  /** Maximum total billed tokens permitted. */
  maxTokens: Schema.optional(Schema.Number),
  /** Maximum estimated USD cost permitted. */
  maxCostUsd: Schema.optional(Schema.Number),
  /** Maximum kernel iterations permitted. */
  maxIterations: Schema.optional(Schema.Number),
});
/** Resource budget ceiling type. */
export type DelegationBudget = typeof DelegationBudgetSchema.Type;

/** Dimension on which {@link carveChildBudget} refused an allocation. */
export type BudgetDenialDimension = "tokens" | "cost" | "iterations" | "invalid";

/** Outcome of carving a child budget out of a parent's remaining allowance. */
export type CarvedChildBudgetResult =
  | {
      readonly ok: true;
      readonly allocated: DelegationBudget;
      readonly parentRemainingAfter: DelegationBudget;
    }
  | {
      readonly ok: false;
      readonly deniedDimension: BudgetDenialDimension;
      readonly reason: string;
    };

/** Typed brief issued by a parent when delegating work to a child. */
export const DelegationBriefSchema = Schema.Struct({
  /** Schema version marker for forward-compatible consumers. */
  schemaVersion: Schema.Literal("c5-delegation-brief.v1"),
  /** Unique identifier linking brief and report. */
  delegationId: Schema.String,
  /** Task identifier of the delegating parent run. */
  parentTaskId: Schema.String,
  /** Logical name/role of the delegated child. */
  childName: Schema.String,
  /** Concrete objective the child is asked to fulfill. */
  objective: Schema.String,
  /** Carved-out budget ceiling allocated to this child. */
  budget: DelegationBudgetSchema,
  /** Narrowed tool/access/egress policy granted to this child. */
  policy: DelegationToolPolicySchema,
  /** Current delegation depth (root child is `1`). */
  depth: Schema.Number,
  /** Maximum allowed delegation depth. */
  maxDepth: Schema.Number,
  /** Optional caller-supplied ISO-8601 issue timestamp. */
  issuedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
/** Typed delegation brief. */
export type DelegationBrief = typeof DelegationBriefSchema.Type;

/** Status self-reported by a delegated child on exit. */
export const DelegationReportedStatusSchema = Schema.Literal(
  "completed",
  "failed",
  "aborted",
  "partial",
);
/** Status self-reported by a delegated child on exit. */
export type DelegationReportedStatus = typeof DelegationReportedStatusSchema.Type;

/** Typed report returned by a delegated child (never trusted without verification). */
export const DelegationReportSchema = Schema.Struct({
  /** Schema version marker for forward-compatible consumers. */
  schemaVersion: Schema.Literal("c5-delegation-report.v1"),
  /** Delegation identifier matching the originating brief. */
  delegationId: Schema.String,
  /** Run identifier of the child execution whose assessment must match. */
  childRunId: Schema.String,
  /** Child's self-reported exit status. */
  reportedStatus: DelegationReportedStatusSchema,
  /** Concise human/parent-readable summary of child output. */
  summary: Schema.String,
  /** Optional child-claimed token usage (cross-checked against assessment). */
  claimedTokensUsed: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Optional child-claimed USD cost (cross-checked against assessment). */
  claimedCostUsd: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Modality-neutral artifacts produced by the child, if any. */
  artifacts: Schema.optional(Schema.Array(ModalityArtifactSchema)),
  /** Optional caller-supplied ISO-8601 completion timestamp. */
  completedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
/** Typed delegation report. */
export type DelegationReport = typeof DelegationReportSchema.Type;

/** Structured mismatch code emitted by {@link verifyChildDelegationReceipt}. */
export type DelegationReceiptMismatchCode =
  | "missing-assessment"
  | "missing-receipt"
  | "run-id-mismatch"
  | "status-contradicts-outcome"
  | "status-contradicts-verdict"
  | "ungrounded-completion"
  | "budget-exceeded-tokens"
  | "budget-exceeded-cost";

/** Single evidence mismatch between a child report and its C5 assessment. */
export interface DelegationReceiptMismatch {
  readonly code: DelegationReceiptMismatchCode;
  readonly detail: string;
}

/** Result of reconciling a child's {@link DelegationReport} against its assessment. */
export interface DelegationReceiptVerification {
  /** `true` iff no mismatches were detected against assessment/receipt evidence. */
  readonly verified: boolean;
  /** Evidence-backed status from the assessment (`"unknown"` when absent). */
  readonly effectiveStatus: RunAssessmentOutcome;
  /** Receipt verdict from the assessment, or `null` if absent. */
  readonly receiptVerdict: RunAssessmentVerdict | null;
  /** All detected mismatches; empty when `verified` is `true`. */
  readonly mismatches: readonly DelegationReceiptMismatch[];
  /** The underlying assessment inspected, or `null` if none was supplied. */
  readonly assessment: RunAssessmentContract | null;
}

const microFloor = (value: number): number => Math.floor(value * 1e6) / 1e6;

const isValidNonNegative = (value: number | undefined): boolean =>
  value === undefined || (Number.isFinite(value) && value >= 0);

const checkDimension = (
  dimension: "tokens" | "cost" | "iterations",
  parentRem: number | undefined,
  req: number | undefined,
):
  | { readonly ok: true; readonly allocated?: number; readonly remainingAfter?: number }
  | { readonly ok: false; readonly deniedDimension: BudgetDenialDimension; readonly reason: string } => {
  if (!isValidNonNegative(req)) {
    return {
      ok: false,
      deniedDimension: "invalid",
      reason: `Delegation refused: requested ${dimension} budget (${String(req)}) must be finite and non-negative.`,
    };
  }
  if (parentRem !== undefined && !Number.isFinite(parentRem)) {
    return {
      ok: false,
      deniedDimension: "invalid",
      reason: `Delegation refused: parent remaining ${dimension} budget (${String(parentRem)}) is not finite.`,
    };
  }
  if (parentRem === undefined) {
    return { ok: true, allocated: req };
  }
  if (parentRem <= 0) {
    return {
      ok: false,
      deniedDimension: dimension,
      reason: `Delegation refused: parent remaining ${dimension} budget is exhausted (${parentRem}).`,
    };
  }
  if (req === undefined) {
    return {
      ok: false,
      deniedDimension: dimension,
      reason: `Delegation refused: child must declare a finite ${dimension} budget under a bounded parent (${parentRem} remaining).`,
    };
  }
  if (req > parentRem) {
    return {
      ok: false,
      deniedDimension: dimension,
      reason: `Delegation refused: requested ${dimension} budget (${req}) exceeds parent remaining (${parentRem}).`,
    };
  }
  const remainingAfter =
    dimension === "cost" ? Math.max(0, microFloor(parentRem - req + 1e-12)) : parentRem - req;
  return { ok: true, allocated: req, remainingAfter };
};

/**
 * Pure carved-out child budget allocator.
 *
 * Enforces `childBudget <= parentRemainingBudget` across tokens, USD cost, and
 * iterations, failing closed when the parent has zero remaining allowance, when
 * the child omits a dimension bounded by the parent, or when the child requests
 * more than remains.
 */
export const carveChildBudget = (
  parentRemaining: DelegationBudget,
  requested: DelegationBudget,
): CarvedChildBudgetResult => {
  const tokens = checkDimension("tokens", parentRemaining.maxTokens, requested.maxTokens);
  if (!tokens.ok) return tokens;

  const cost = checkDimension("cost", parentRemaining.maxCostUsd, requested.maxCostUsd);
  if (!cost.ok) return cost;

  const iterations = checkDimension("iterations", parentRemaining.maxIterations, requested.maxIterations);
  if (!iterations.ok) return iterations;

  const allocated: DelegationBudget = {
    ...(tokens.allocated !== undefined ? { maxTokens: tokens.allocated } : {}),
    ...(cost.allocated !== undefined ? { maxCostUsd: cost.allocated } : {}),
    ...(iterations.allocated !== undefined ? { maxIterations: iterations.allocated } : {}),
  };
  const parentRemainingAfter: DelegationBudget = {
    ...(tokens.remainingAfter !== undefined ? { maxTokens: tokens.remainingAfter } : {}),
    ...(cost.remainingAfter !== undefined ? { maxCostUsd: cost.remainingAfter } : {}),
    ...(iterations.remainingAfter !== undefined ? { maxIterations: iterations.remainingAfter } : {}),
  };
  return { ok: true, allocated, parentRemainingAfter };
};

/**
 * Monotonic policy narrowing guaranteeing `child ⊆ parent`.
 *
 * - `allow` lists are intersected when both are present; if only one is set it
 *   is preserved (never widened).
 * - `deny` lists are unioned (deduplicated) so parent denials can never be
 *   re-allowed by a child.
 * - `access` reuses {@link tightenAccess} so `"read-only"` never widens back
 *   to `"inherit"`.
 * - `egress` flags are combined with logical AND so egress can only become
 *   stricter.
 * - `posture` uses `narrowApprovalPosture` (the less permissive of the two);
 *   if only one side sets it, it is preserved, so a child never widens a parent.
 */
export const narrowDelegationPolicy = (
  parent: DelegationToolPolicy,
  child: DelegationToolPolicy,
): DelegationToolPolicy => {
  const allow =
    parent.allow !== undefined && child.allow !== undefined
      ? parent.allow.filter((name) => child.allow!.includes(name))
      : parent.allow !== undefined
        ? [...parent.allow]
        : child.allow !== undefined
          ? [...child.allow]
          : undefined;

  const denySet = new Set<string>([...(parent.deny ?? []), ...(child.deny ?? [])]);
  const deny = denySet.size > 0 ? [...denySet] : undefined;

  const access =
    parent.access !== undefined || child.access !== undefined
      ? tightenAccess(parent.access, child.access)
      : undefined;

  const egress: DelegationEgressPolicy | undefined =
    parent.egress !== undefined && child.egress !== undefined
      ? {
          allowNetwork: parent.egress.allowNetwork && child.egress.allowNetwork,
          allowFileWrite: parent.egress.allowFileWrite && child.egress.allowFileWrite,
          allowShell: parent.egress.allowShell && child.egress.allowShell,
        }
      : parent.egress !== undefined
        ? { ...parent.egress }
        : child.egress !== undefined
          ? { ...child.egress }
          : undefined;

  const posture =
    parent.posture !== undefined && child.posture !== undefined
      ? narrowApprovalPosture(parent.posture, child.posture)
      : (parent.posture ?? child.posture);

  return {
    ...(allow !== undefined ? { allow } : {}),
    ...(deny !== undefined ? { deny } : {}),
    ...(access !== undefined ? { access } : {}),
    ...(egress !== undefined ? { egress } : {}),
    ...(posture !== undefined ? { posture } : {}),
  };
};

/**
 * Verify a child's self-reported {@link DelegationReport} against its C5
 * {@link RunAssessmentContract} (reusing TrustReceipt / Trace / BTpS facts).
 *
 * Pure and fail-closed: missing assessment or receipt evidence fails
 * verification, and `effectiveStatus` always reflects the assessment outcome
 * rather than trusting `report.reportedStatus`.
 */
export const verifyChildDelegationReceipt = (
  report: DelegationReport,
  assessment: RunAssessmentContract | null | undefined,
  allocatedBudget?: DelegationBudget,
): DelegationReceiptVerification => {
  if (assessment === null || assessment === undefined) {
    return {
      verified: false,
      effectiveStatus: "unknown",
      receiptVerdict: null,
      mismatches: [
        {
          code: "missing-assessment",
          detail: `No C5 RunAssessment supplied for child run "${report.childRunId}".`,
        },
      ],
      assessment: null,
    };
  }

  const mismatches: DelegationReceiptMismatch[] = [];

  if (assessment.runId !== report.childRunId) {
    mismatches.push({
      code: "run-id-mismatch",
      detail: `Report childRunId "${report.childRunId}" does not match assessment runId "${assessment.runId}".`,
    });
  }

  if (assessment.receiptVerdict === null) {
    mismatches.push({
      code: "missing-receipt",
      detail: `Assessment for child run "${assessment.runId}" has no receipt verdict to verify report.`,
    });
  }

  if (
    report.reportedStatus === "completed" &&
    (assessment.outcome === "failed" ||
      assessment.outcome === "aborted" ||
      assessment.outcome === "partial")
  ) {
    mismatches.push({
      code: "status-contradicts-outcome",
      detail: `Child reported "completed" but assessment outcome is "${assessment.outcome}".`,
    });
  }

  if (
    report.reportedStatus === "partial" &&
    (assessment.outcome === "failed" || assessment.outcome === "aborted")
  ) {
    mismatches.push({
      code: "status-contradicts-outcome",
      detail: `Child reported "partial" but assessment outcome is "${assessment.outcome}".`,
    });
  }

  if (
    report.reportedStatus === "completed" &&
    (assessment.receiptVerdict === "failed" || assessment.receiptVerdict === "abstained")
  ) {
    mismatches.push({
      code: "status-contradicts-verdict",
      detail: `Child reported "completed" but receipt verdict is "${assessment.receiptVerdict}".`,
    });
  }

  if (report.reportedStatus === "completed" && assessment.receiptVerdict === "ungrounded") {
    mismatches.push({
      code: "ungrounded-completion",
      detail: `Child reported "completed" but receipt verdict is "ungrounded".`,
    });
  }

  if (
    allocatedBudget?.maxTokens !== undefined &&
    assessment.efficiency.totalBilledTokens !== null &&
    assessment.efficiency.totalBilledTokens > allocatedBudget.maxTokens
  ) {
    mismatches.push({
      code: "budget-exceeded-tokens",
      detail: `Assessment billed tokens (${assessment.efficiency.totalBilledTokens}) exceed allocated budget (${allocatedBudget.maxTokens}).`,
    });
  }

  if (
    allocatedBudget?.maxCostUsd !== undefined &&
    assessment.efficiency.estimatedCostUsd !== null &&
    assessment.efficiency.estimatedCostUsd > allocatedBudget.maxCostUsd
  ) {
    mismatches.push({
      code: "budget-exceeded-cost",
      detail: `Assessment estimated cost (${assessment.efficiency.estimatedCostUsd}) exceeds allocated budget (${allocatedBudget.maxCostUsd}).`,
    });
  }

  return {
    verified: mismatches.length === 0,
    effectiveStatus: assessment.outcome,
    receiptVerdict: assessment.receiptVerdict,
    mismatches,
    assessment,
  };
};
