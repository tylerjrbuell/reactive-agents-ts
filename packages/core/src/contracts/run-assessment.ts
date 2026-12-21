import { Schema } from "effect";
import { ModalityArtifactSchema, type ModalityArtifact } from "./artifact.js";

/**
 * Canonical C5 RunAssessment contract (09-UNIFIED-PROGRAM.md v2 §3 C5 / Step 5).
 *
 * Unlike the in-loop per-iteration `RunAssessment` in `@reactive-agents/reasoning`
 * (which estimates live progress during execution), this contract is a pure,
 * post-run / cross-boundary projection derived from existing Trace, TrustReceipt,
 * RunLedger, and Billed Tokens per Solved Task (BTpS) facts.
 *
 * Honest-claims law: every metric whose source fact is absent or cannot be
 * computed without division-by-zero is explicitly `null`. No score is ever
 * fabricated or defaulted to `0`.
 */

/** High-level run outcome recorded in a C5 assessment. */
export const RunAssessmentOutcomeSchema = Schema.Literal(
  "completed",
  "failed",
  "aborted",
  "partial",
  "unknown",
);
/** High-level run outcome union. */
export type RunAssessmentOutcome = typeof RunAssessmentOutcomeSchema.Type;

/** Evidence-grade verdict mirrored from `TrustReceipt["verdict"]`. */
export const RunAssessmentVerdictSchema = Schema.Literal(
  "tool-grounded",
  "partially-grounded",
  "ungrounded",
  "abstained",
  "failed",
);
/** Evidence-grade verdict union. */
export type RunAssessmentVerdict = typeof RunAssessmentVerdictSchema.Type;

/** Fact source keys that may contribute to a C5 assessment. */
export const RunAssessmentSourceSchema = Schema.Literal(
  "trace",
  "receipt",
  "ledger",
  "btps",
);
/** Fact source key union. */
export type RunAssessmentSource = typeof RunAssessmentSourceSchema.Type;

/** Completeness grade based on how many of the four canonical fact sources were supplied. */
export const RunAssessmentCompletenessSchema = Schema.Literal(
  "complete",
  "partial",
  "minimal",
);
/** Completeness grade union. */
export type RunAssessmentCompleteness = typeof RunAssessmentCompletenessSchema.Type;

/** Tool-call summary; unavailable counts are `null`. */
export const RunAssessmentToolCallsSchema = Schema.Struct({
  /** Successful tool calls, or `null` when receipt stats are absent. */
  ok: Schema.NullOr(Schema.Number),
  /** Failed tool calls, or `null` when receipt stats are absent. */
  failed: Schema.NullOr(Schema.Number),
  /** `ok + failed` when both are present, otherwise `null`. */
  total: Schema.NullOr(Schema.Number),
  /** Distinct substantive tools used, or `null` when unavailable. */
  distinctUsed: Schema.NullOr(Schema.Number),
});
/** Tool-call summary type. */
export type RunAssessmentToolCalls = typeof RunAssessmentToolCallsSchema.Type;

/** Deliverable completion summary; unavailable counts are `null`. */
export const RunAssessmentDeliverablesSchema = Schema.Struct({
  /** Number of declared deliverables produced, or `null` if unavailable. */
  produced: Schema.NullOr(Schema.Number),
  /** Number of declared deliverables missing, or `null` if unavailable. */
  missing: Schema.NullOr(Schema.Number),
  /**
   * `true` iff `produced` and `missing` are present, at least one deliverable
   * was declared, and `missing === 0`; `false` if `missing > 0`; else `null`.
   */
  complete: Schema.NullOr(Schema.Boolean),
});
/** Deliverable completion summary type. */
export type RunAssessmentDeliverables = typeof RunAssessmentDeliverablesSchema.Type;

/** Requirement completion summary from RunLedger; unavailable counts are `null`. */
export const RunAssessmentRequirementsSchema = Schema.Struct({
  /** Satisfied requirement count, or `null` if ledger facts are absent. */
  satisfied: Schema.NullOr(Schema.Number),
  /** Outstanding requirement count, or `null` if ledger facts are absent. */
  outstanding: Schema.NullOr(Schema.Number),
  /** Blocked requirement count, or `null` if ledger facts are absent. */
  blocked: Schema.NullOr(Schema.Number),
  /**
   * `satisfied / (satisfied + outstanding + blocked)` when all three counts are
   * present and the denominator is positive; otherwise `null`.
   */
  completionRatio: Schema.NullOr(Schema.Number),
});
/** Requirement completion summary type. */
export type RunAssessmentRequirements = typeof RunAssessmentRequirementsSchema.Type;

/**
 * Token, cost, and cache-efficiency metrics aligned with the four invariants
 * in 09-UNIFIED-PROGRAM.md v2 §2. Every unavailable field is `null`.
 */
export const RunAssessmentEfficiencySchema = Schema.Struct({
  /** Total billed tokens across the run/cohort, or `null` if unavailable. */
  totalBilledTokens: Schema.NullOr(Schema.Number),
  /** Solved task count used as BTpS denominator, or `null` if unavailable. */
  solvedTasks: Schema.NullOr(Schema.Number),
  /**
   * Billed Tokens per Solved Task (`totalBilledTokens / solvedTasks`).
   * Strictly `null` when either input is absent or `solvedTasks <= 0`.
   */
  btps: Schema.NullOr(Schema.Number),
  /** Mean billed tokens per task, or `null` if unavailable. */
  meanBilledTokens: Schema.NullOr(Schema.Number),
  /** Estimated USD cost, or `null` if unavailable. */
  estimatedCostUsd: Schema.NullOr(Schema.Number),
  /** Whether system + tool-schema prefix hashes stayed stable across passes, or `null`. */
  prefixHashStable: Schema.NullOr(Schema.Boolean),
  /** Count of off-ledger LLM calls detected, or `null` if not instrumented. */
  offLedgerLlmCalls: Schema.NullOr(Schema.Number),
});
/** Efficiency metrics type. */
export type RunAssessmentEfficiency = typeof RunAssessmentEfficiencySchema.Type;

// ─── Input facts schemas ─────────────────────────────────────────────────────

/** Trace-derived input facts for {@link deriveRunAssessment}. */
export const RunAssessmentTraceFactsSchema = Schema.Struct({
  /** Run outcome observed in the trace. */
  outcome: RunAssessmentOutcomeSchema,
  /** Wall-clock duration in milliseconds, if recorded. */
  durationMs: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Total kernel iterations executed, if recorded. */
  iterations: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Whether prefix hashes remained stable across passes, if measured. */
  prefixHashStable: Schema.optional(Schema.NullOr(Schema.Boolean)),
  /** Count of off-ledger LLM calls observed, if measured. */
  offLedgerLlmCalls: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Modality-neutral artifacts attached to the trace, if any. */
  artifacts: Schema.optional(Schema.Array(ModalityArtifactSchema)),
});
/** Trace-derived input facts type. */
export type RunAssessmentTraceFacts = typeof RunAssessmentTraceFactsSchema.Type;

/** TrustReceipt-derived input facts for {@link deriveRunAssessment}. */
export const RunAssessmentReceiptFactsSchema = Schema.Struct({
  /** Evidence-grade verdict from the receipt. */
  verdict: RunAssessmentVerdictSchema,
  /** Verdict confidence in `[0, 1]`, if recorded. */
  confidence: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Distinct substantive tools used, if recorded. */
  toolsUsedCount: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Successful tool call count, if recorded. */
  toolCallsOk: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Failed tool call count, if recorded. */
  toolCallsFailed: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Produced deliverable count, if declared on the receipt. */
  deliverablesProduced: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Missing deliverable count, if declared on the receipt. */
  deliverablesMissing: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Harness intervention count, if recorded. */
  interventionsCount: Schema.optional(Schema.NullOr(Schema.Number)),
});
/** TrustReceipt-derived input facts type. */
export type RunAssessmentReceiptFacts = typeof RunAssessmentReceiptFactsSchema.Type;

/** RunLedger-derived input facts for {@link deriveRunAssessment}. */
export const RunAssessmentLedgerFactsSchema = Schema.Struct({
  /** Satisfied requirement count, if recorded. */
  requirementsSatisfied: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Outstanding requirement count, if recorded. */
  requirementsOutstanding: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Blocked requirement count, if recorded. */
  requirementsBlocked: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Cumulative new substantive evidence delta, if recorded. */
  evidenceDeltaTotal: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Total recorded artifact entries in the ledger, if known. */
  artifactCount: Schema.optional(Schema.NullOr(Schema.Number)),
});
/** RunLedger-derived input facts type. */
export type RunAssessmentLedgerFacts = typeof RunAssessmentLedgerFactsSchema.Type;

/** BTpS / cost-accounting input facts for {@link deriveRunAssessment}. */
export const RunAssessmentBtpsFactsSchema = Schema.Struct({
  /** Total billed tokens, if accounted. */
  totalBilledTokens: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Number of solved tasks, if evaluated. */
  solvedTasks: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Mean billed tokens per task, if evaluated. */
  meanBilledTokens: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Estimated USD cost, if priced. */
  estimatedCostUsd: Schema.optional(Schema.NullOr(Schema.Number)),
});
/** BTpS / cost-accounting input facts type. */
export type RunAssessmentBtpsFacts = typeof RunAssessmentBtpsFactsSchema.Type;

/** Verification summary projected into C5 RunAssessment (C3 One Trust Spine). */
export const RunAssessmentVerificationSchema = Schema.Struct({
  /** Execution status of verification: verified, errored, or skipped. */
  status: Schema.Literal("verified", "errored", "skipped"),
  /** Verification tier that produced this result (`tier0` deterministic, `tier1` LLM-backed). */
  tier: Schema.Literal("tier0", "tier1"),
  /** Overall verification score in `[0, 1]`, omitted when errored or skipped. */
  overallScore: Schema.optional(Schema.Number),
  /** Recommendation from verification (e.g. `"accept"`, `"review"`, `"reject"`). */
  recommendation: Schema.optional(Schema.String),
  /** Error reason when `status === "errored"`. */
  errorReason: Schema.optional(Schema.String),
});
/** Verification summary type. */
export type RunAssessmentVerification = typeof RunAssessmentVerificationSchema.Type;

/** Combined input fact bundle passed to {@link deriveRunAssessment}. */
export const RunAssessmentFactsSchema = Schema.Struct({
  /** Identifier of the assessed run. */
  runId: Schema.String,
  /** Optional caller-supplied ISO-8601 timestamp (pure helper never calls `Date.now()`). */
  assessedAt: Schema.optional(Schema.NullOr(Schema.String)),
  /** Trace facts, or `null`/`undefined` when no trace is available. */
  trace: Schema.optional(Schema.NullOr(RunAssessmentTraceFactsSchema)),
  /** Receipt facts, or `null`/`undefined` when no receipt is available. */
  receipt: Schema.optional(Schema.NullOr(RunAssessmentReceiptFactsSchema)),
  /** RunLedger facts, or `null`/`undefined` when no ledger projection is available. */
  ledger: Schema.optional(Schema.NullOr(RunAssessmentLedgerFactsSchema)),
  /** BTpS/cost facts, or `null`/`undefined` when token accounting is unavailable. */
  btps: Schema.optional(Schema.NullOr(RunAssessmentBtpsFactsSchema)),
  /** Optional verification projection (C3 One Trust Spine). */
  verification: Schema.optional(RunAssessmentVerificationSchema),
});
/** Combined input fact bundle type. */
export type RunAssessmentFacts = typeof RunAssessmentFactsSchema.Type;

// ─── Output contract ─────────────────────────────────────────────────────────

/** Canonical C5 RunAssessment output schema (honest nullable projection). */
export const RunAssessmentSchema = Schema.Struct({
  /** Schema version marker for forward-compatible wire/storage consumers. */
  schemaVersion: Schema.Literal("c5-run-assessment.v1"),
  /** Identifier of the assessed run. */
  runId: Schema.String,
  /** Caller-supplied assessment timestamp, or `null` if not provided. */
  assessedAt: Schema.NullOr(Schema.String),
  /** High-level run outcome; `"unknown"` when no source establishes it. */
  outcome: RunAssessmentOutcomeSchema,
  /** Evidence-grade verdict from receipt, or `null` when receipt is absent. */
  receiptVerdict: Schema.NullOr(RunAssessmentVerdictSchema),
  /** Verdict confidence in `[0, 1]`, or `null` when absent. */
  receiptConfidence: Schema.NullOr(Schema.Number),
  /** Wall-clock duration in milliseconds, or `null` when absent. */
  durationMs: Schema.NullOr(Schema.Number),
  /** Total kernel iterations executed, or `null` when absent. */
  iterations: Schema.NullOr(Schema.Number),
  /** Tool-call counts from the receipt. */
  toolCalls: RunAssessmentToolCallsSchema,
  /** Deliverable completion summary from the receipt. */
  deliverables: RunAssessmentDeliverablesSchema,
  /** Requirement completion summary from the ledger. */
  requirements: RunAssessmentRequirementsSchema,
  /** Cumulative substantive evidence delta from the ledger, or `null`. */
  evidenceDeltaTotal: Schema.NullOr(Schema.Number),
  /** Harness intervention count from the receipt, or `null`. */
  interventionsCount: Schema.NullOr(Schema.Number),
  /** Modality-neutral artifacts attached to the run. */
  artifacts: Schema.Array(ModalityArtifactSchema),
  /** Artifact count from ledger or trace artifacts; `null` if neither source exists. */
  artifactCount: Schema.NullOr(Schema.Number),
  /** Cost, token, BTpS, and cache-stability metrics. */
  efficiency: RunAssessmentEfficiencySchema,
  /** Canonical fact sources that were absent when this assessment was derived. */
  missingSources: Schema.Array(RunAssessmentSourceSchema),
  /** Completeness grade derived from `missingSources`. */
  completeness: RunAssessmentCompletenessSchema,
  /** Optional verification summary projected from Tier-0 / Tier-1 verification. */
  verification: Schema.optional(RunAssessmentVerificationSchema),
});
/** Canonical C5 RunAssessment output type. */
export type RunAssessmentContract = typeof RunAssessmentSchema.Type;

// ─── Pure derivation helper ──────────────────────────────────────────────────

/**
 * Derive a C5 {@link RunAssessmentContract} from existing Trace, Receipt,
 * RunLedger, and BTpS facts.
 *
 * Pure and deterministic: performs no I/O, never calls `Date.now()`, and
 * never fabricates scores or defaults missing metrics to `0`.
 */
export function deriveRunAssessment(facts: RunAssessmentFacts): RunAssessmentContract {
  const trace = facts.trace ?? null;
  const receipt = facts.receipt ?? null;
  const ledger = facts.ledger ?? null;
  const btps = facts.btps ?? null;

  const missingSources: RunAssessmentSource[] = [];
  if (trace === null) missingSources.push("trace");
  if (receipt === null) missingSources.push("receipt");
  if (ledger === null) missingSources.push("ledger");
  if (btps === null) missingSources.push("btps");

  const completeness: RunAssessmentCompleteness =
    missingSources.length === 0
      ? "complete"
      : missingSources.length === 4
        ? "minimal"
        : "partial";

  const outcome: RunAssessmentOutcome =
    trace !== null
      ? trace.outcome
      : receipt !== null
        ? receipt.verdict === "failed"
          ? "failed"
          : receipt.verdict === "abstained"
            ? "partial"
            : "unknown"
        : "unknown";

  const toolCallsOk = receipt?.toolCallsOk ?? null;
  const toolCallsFailed = receipt?.toolCallsFailed ?? null;
  const toolCallsTotal =
    toolCallsOk !== null && toolCallsFailed !== null
      ? toolCallsOk + toolCallsFailed
      : null;

  const deliverablesProduced = receipt?.deliverablesProduced ?? null;
  const deliverablesMissing = receipt?.deliverablesMissing ?? null;
  const deliverablesComplete =
    deliverablesProduced !== null &&
    deliverablesMissing !== null &&
    deliverablesProduced + deliverablesMissing > 0
      ? deliverablesMissing === 0
      : null;

  const reqSatisfied = ledger?.requirementsSatisfied ?? null;
  const reqOutstanding = ledger?.requirementsOutstanding ?? null;
  const reqBlocked = ledger?.requirementsBlocked ?? null;
  const reqTotal =
    reqSatisfied !== null && reqOutstanding !== null && reqBlocked !== null
      ? reqSatisfied + reqOutstanding + reqBlocked
      : null;
  const reqCompletionRatio =
    reqSatisfied !== null && reqTotal !== null && reqTotal > 0
      ? reqSatisfied / reqTotal
      : null;

  const artifacts: readonly ModalityArtifact[] = trace?.artifacts ?? [];
  const artifactCount =
    ledger?.artifactCount != null
      ? ledger.artifactCount
      : trace?.artifacts !== undefined
        ? artifacts.length
        : null;

  const totalBilledTokens = btps?.totalBilledTokens ?? null;
  const solvedTasks = btps?.solvedTasks ?? null;
  const btpsValue =
    totalBilledTokens !== null && solvedTasks !== null && solvedTasks > 0
      ? totalBilledTokens / solvedTasks
      : null;

  return {
    schemaVersion: "c5-run-assessment.v1",
    runId: facts.runId,
    assessedAt: facts.assessedAt ?? null,
    outcome,
    receiptVerdict: receipt?.verdict ?? null,
    receiptConfidence: receipt?.confidence ?? null,
    durationMs: trace?.durationMs ?? null,
    iterations: trace?.iterations ?? null,
    toolCalls: {
      ok: toolCallsOk,
      failed: toolCallsFailed,
      total: toolCallsTotal,
      distinctUsed: receipt?.toolsUsedCount ?? null,
    },
    deliverables: {
      produced: deliverablesProduced,
      missing: deliverablesMissing,
      complete: deliverablesComplete,
    },
    requirements: {
      satisfied: reqSatisfied,
      outstanding: reqOutstanding,
      blocked: reqBlocked,
      completionRatio: reqCompletionRatio,
    },
    evidenceDeltaTotal: ledger?.evidenceDeltaTotal ?? null,
    interventionsCount: receipt?.interventionsCount ?? null,
    artifacts: [...artifacts],
    artifactCount,
    efficiency: {
      totalBilledTokens,
      solvedTasks,
      btps: btpsValue,
      meanBilledTokens: btps?.meanBilledTokens ?? null,
      estimatedCostUsd: btps?.estimatedCostUsd ?? null,
      prefixHashStable: trace?.prefixHashStable ?? null,
      offLedgerLlmCalls: trace?.offLedgerLlmCalls ?? null,
    },
    missingSources,
    completeness,
    ...(facts.verification !== undefined ? { verification: facts.verification } : {}),
  };
}
