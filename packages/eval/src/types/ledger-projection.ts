import { Schema } from "effect";
import { DimensionScoreSchema } from "./eval-result.js";

// ─── Dimension Names ──────────────────────────────────────────────────────────

/**
 * The four deterministic RunLedger projection dimension names (W4 / C4).
 * Every dimension projects purely from existing RunLedger facts with no new
 * runtime instrumentation and no LLM judge call.
 */
export const LEDGER_DIMENSION_NAMES = [
  "context-efficiency-ratio",
  "verification-cost-overhead",
  "trajectory-recovery-rate",
  "memory-hygiene-index",
] as const;

export const LedgerDimensionNameSchema = Schema.Literal(
  "context-efficiency-ratio",
  "verification-cost-overhead",
  "trajectory-recovery-rate",
  "memory-hygiene-index",
);

/** Union of the four deterministic RunLedger evaluation dimension names. */
export type LedgerDimensionName = typeof LedgerDimensionNameSchema.Type;

// ─── RunLedger Structural View ────────────────────────────────────────────────
// Structural Effect-Schema mirror of `RunLedger` (`packages/reasoning/src/kernel/ledger/run-ledger.ts`).
// Kept structurally compatible so any `RunLedger` from `@reactive-agents/reasoning`
// passes directly without casts and without introducing a package dependency cycle.

const LedgerEntryBaseFields = {
  seq: Schema.Number,
  iteration: Schema.Number,
  pass: Schema.optional(Schema.String),
};

export const EvalToolInvocationEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("tool-invocation"),
  toolName: Schema.String,
  args: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.Unknown })),
  toolCallId: Schema.optional(Schema.String),
  stepId: Schema.optional(Schema.String),
});
export type EvalToolInvocationEntry = typeof EvalToolInvocationEntrySchema.Type;

export const EvalToolResultEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("tool-result"),
  toolName: Schema.optional(Schema.String),
  toolCallId: Schema.optional(Schema.String),
  success: Schema.Boolean,
  delegatedToolsUsed: Schema.optional(Schema.Array(Schema.String)),
  preview: Schema.String,
  storedKey: Schema.optional(Schema.String),
  extractedFact: Schema.optional(Schema.String),
  harnessAuthored: Schema.optional(Schema.Boolean),
  refused: Schema.optional(Schema.Boolean),
  stepId: Schema.optional(Schema.String),
});
export type EvalToolResultEntry = typeof EvalToolResultEntrySchema.Type;

export const EvalArtifactEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("artifact"),
  path: Schema.String,
  op: Schema.Literal("write", "append", "delete", "unknown"),
  digest: Schema.optional(Schema.String),
  toolCallId: Schema.optional(Schema.String),
});
export type EvalArtifactEntry = typeof EvalArtifactEntrySchema.Type;

export const EvalRequirementEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("requirement"),
  requirementId: Schema.String,
  status: Schema.Literal("declared", "satisfied", "blocked"),
  evidenceRef: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  requirementKind: Schema.optional(Schema.String),
});
export type EvalRequirementEntry = typeof EvalRequirementEntrySchema.Type;

export const EvalChecklistItemEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("checklist-item"),
  change: Schema.Unknown,
  toolCallId: Schema.optional(Schema.String),
  origin: Schema.optional(Schema.String),
  provenance: Schema.optional(Schema.Literal("harness:evidence", "harness:answer")),
});
export type EvalChecklistItemEntry = typeof EvalChecklistItemEntrySchema.Type;

export const EvalClaimEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("claim"),
  text: Schema.String,
  value: Schema.optional(Schema.Number),
  grounded: Schema.optional(Schema.Boolean),
  sourceStepId: Schema.optional(Schema.String),
});
export type EvalClaimEntry = typeof EvalClaimEntrySchema.Type;

export const EvalVerdictEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("verdict"),
  gate: Schema.Literal("per-step", "in-loop", "terminal"),
  verified: Schema.Boolean,
  reason: Schema.optional(Schema.String),
  terminatedBy: Schema.optional(Schema.String),
  unmet: Schema.optional(Schema.Array(Schema.Unknown)),
  authorityClass: Schema.optional(Schema.Literal("deterministic", "model-grade", "lexical")),
  evidence: Schema.optional(Schema.Literal("none")),
});
export type EvalVerdictEntry = typeof EvalVerdictEntrySchema.Type;

export const EvalHarnessSignalEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("harness-signal"),
  signal: Schema.String,
  detail: Schema.optional(Schema.String),
  stepId: Schema.optional(Schema.String),
});
export type EvalHarnessSignalEntry = typeof EvalHarnessSignalEntrySchema.Type;

export const EvalHandoffEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("handoff"),
  from: Schema.String,
  to: Schema.String,
  summary: Schema.String,
  protocolStrikes: Schema.optional(Schema.Number),
});
export type EvalHandoffEntry = typeof EvalHandoffEntrySchema.Type;

export const EvalCompactionMarkerEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("compaction-marker"),
  droppedRefs: Schema.Array(Schema.String),
  reason: Schema.optional(Schema.String),
});
export type EvalCompactionMarkerEntry = typeof EvalCompactionMarkerEntrySchema.Type;

export const EvalResultTruncatedEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("result-truncated"),
  truncatedRefs: Schema.Array(Schema.String),
});
export type EvalResultTruncatedEntry = typeof EvalResultTruncatedEntrySchema.Type;

export const EvalSkillActivatedEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("skill-activated"),
  name: Schema.String,
  sha256: Schema.String,
  source: Schema.String,
  via: Schema.Literal("agent", "pin", "user", "relevance"),
  tokens: Schema.Number,
  toolCallId: Schema.optional(Schema.String),
});
export type EvalSkillActivatedEntry = typeof EvalSkillActivatedEntrySchema.Type;

export const EvalPlanFindingEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("plan-finding"),
  id: Schema.String,
  tool: Schema.String,
  summary: Schema.String,
});
export type EvalPlanFindingEntry = typeof EvalPlanFindingEntrySchema.Type;

export const EvalUserSteeringEntrySchema = Schema.Struct({
  ...LedgerEntryBaseFields,
  kind: Schema.Literal("user-steering"),
  id: Schema.String,
  preview: Schema.String,
});
export type EvalUserSteeringEntry = typeof EvalUserSteeringEntrySchema.Type;

export const EvalLedgerEntrySchema = Schema.Union(
  EvalToolInvocationEntrySchema,
  EvalToolResultEntrySchema,
  EvalArtifactEntrySchema,
  EvalRequirementEntrySchema,
  EvalChecklistItemEntrySchema,
  EvalClaimEntrySchema,
  EvalVerdictEntrySchema,
  EvalHarnessSignalEntrySchema,
  EvalHandoffEntrySchema,
  EvalCompactionMarkerEntrySchema,
  EvalResultTruncatedEntrySchema,
  EvalSkillActivatedEntrySchema,
  EvalPlanFindingEntrySchema,
  EvalUserSteeringEntrySchema,
);

/** Structural union of RunLedger entries consumed by eval projections. */
export type EvalLedgerEntry = typeof EvalLedgerEntrySchema.Type;

export const EvalRunLedgerSchema = Schema.Array(EvalLedgerEntrySchema);

/** Readonly RunLedger array accepted by all pure ledger dimension projections. */
export type EvalRunLedger = typeof EvalRunLedgerSchema.Type;

// ─── Projection Breakdown Schemas ─────────────────────────────────────────────

export const ContextEfficiencyBreakdownSchema = Schema.Struct({
  contextUnits: Schema.Number,
  droppedRefCount: Schema.Number,
  truncatedRefCount: Schema.Number,
  redundantCallCount: Schema.Number,
  noShrinkCount: Schema.Number,
  refusedOrGuardCount: Schema.Number,
  wasteUnits: Schema.Number,
  hasData: Schema.Boolean,
});
export type ContextEfficiencyBreakdown = typeof ContextEfficiencyBreakdownSchema.Type;

export const ContextEfficiencyProjectionSchema = Schema.Struct({
  score: DimensionScoreSchema,
  breakdown: ContextEfficiencyBreakdownSchema,
});
export type ContextEfficiencyProjection = typeof ContextEfficiencyProjectionSchema.Type;

export const VerificationCostBreakdownSchema = Schema.Struct({
  totalEntries: Schema.Number,
  overheadEntries: Schema.Number,
  verificationRetryEntries: Schema.Number,
  totalVerdicts: Schema.Number,
  rejectedVerdicts: Schema.Number,
  extraVerdicts: Schema.Number,
  overheadRatio: Schema.Number,
  hasData: Schema.Boolean,
});
export type VerificationCostBreakdown = typeof VerificationCostBreakdownSchema.Type;

export const VerificationCostProjectionSchema = Schema.Struct({
  score: DimensionScoreSchema,
  breakdown: VerificationCostBreakdownSchema,
});
export type VerificationCostProjection = typeof VerificationCostProjectionSchema.Type;

export const TrajectoryRecoveryBreakdownSchema = Schema.Struct({
  disruptions: Schema.Number,
  recovered: Schema.Number,
  unrecovered: Schema.Number,
  toolFailures: Schema.Number,
  rejectedVerdicts: Schema.Number,
  blockedRequirements: Schema.Number,
  handoffs: Schema.Number,
  refusedOrGuardEvents: Schema.Number,
  hasData: Schema.Boolean,
});
export type TrajectoryRecoveryBreakdown = typeof TrajectoryRecoveryBreakdownSchema.Type;

export const TrajectoryRecoveryProjectionSchema = Schema.Struct({
  score: DimensionScoreSchema,
  breakdown: TrajectoryRecoveryBreakdownSchema,
});
export type TrajectoryRecoveryProjection = typeof TrajectoryRecoveryProjectionSchema.Type;

export const MemoryHygieneBreakdownSchema = Schema.Struct({
  groundedClaims: Schema.Number,
  ungroundedClaims: Schema.Number,
  cleanMemoryOps: Schema.Number,
  failedMemoryOps: Schema.Number,
  duplicateMemoryWrites: Schema.Number,
  resolvableDroppedRefs: Schema.Number,
  unresolvableDroppedRefs: Schema.Number,
  cleanChecks: Schema.Number,
  violations: Schema.Number,
  totalChecks: Schema.Number,
  hasData: Schema.Boolean,
});
export type MemoryHygieneBreakdown = typeof MemoryHygieneBreakdownSchema.Type;

export const MemoryHygieneProjectionSchema = Schema.Struct({
  score: DimensionScoreSchema,
  breakdown: MemoryHygieneBreakdownSchema,
});
export type MemoryHygieneProjection = typeof MemoryHygieneProjectionSchema.Type;

export const LedgerDimensionsProjectionSchema = Schema.Struct({
  contextEfficiencyRatio: ContextEfficiencyProjectionSchema,
  verificationCostOverhead: VerificationCostProjectionSchema,
  trajectoryRecoveryRate: TrajectoryRecoveryProjectionSchema,
  memoryHygieneIndex: MemoryHygieneProjectionSchema,
  scores: Schema.Array(DimensionScoreSchema),
});
export type LedgerDimensionsProjection = typeof LedgerDimensionsProjectionSchema.Type;
