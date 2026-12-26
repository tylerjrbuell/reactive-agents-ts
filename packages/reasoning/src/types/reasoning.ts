// File: src/types/reasoning.ts
import { Schema } from "effect";
import { ReasoningStepSchema } from "./step.js";

// ─── Reasoning Strategy ───
// Canonical definition lives in @reactive-agents/core.
// Re-export here so downstream reasoning code can import from either package.
import {
  PauseReasonKindSchema,
  PendingApprovalBatchSchema,
  ReasoningStrategy,
  TrustGrantSchema,
} from "@reactive-agents/core";
import type { RunLedger } from "../kernel/ledger/run-ledger.js";
export { ReasoningStrategy };

// ─── Result Status ───

/**
 * How a reasoning run ended, as the caller sees it.
 *
 * - `completed` — the run delivered an answer the terminal authority blessed.
 * - `partial`   — the run shipped real work that is not a verified answer
 *   (unverified ship, budget stop, outstanding criteria).
 * - `abstained` — the run honestly declined to answer (no grounded answer was
 *   possible). Not a success and not a fault: the output is empty or the
 *   model's own explanation, and the cause rides `error` (owner decision
 *   2026-11-10). `metadata.abstention` names why.
 * - `failed`    — the run stopped without an answer; the cause rides `error`.
 */
export const ReasoningStatus = Schema.Literal("completed", "failed", "partial", "abstained");
export type ReasoningStatus = typeof ReasoningStatus.Type;

// ─── Reasoning Metadata ───

export const ReasoningMetadataSchema = Schema.Struct({
  duration: Schema.Number, // ms
  cost: Schema.Number, // USD
  tokensUsed: Schema.Number,
  /** Cumulative prompt tokens (optional — providers/strategies may not split). */
  inputTokens: Schema.optional(Schema.Number),
  /** Cumulative completion tokens (optional — providers/strategies may not split). */
  outputTokens: Schema.optional(Schema.Number),
  stepsCount: Schema.Number,
  /**
   * Kernel turns the run took, summed over every kernel pass (the kernel's own
   * `state.iteration`). One tool turn is one iteration, while it adds three
   * steps (thought, action, observation) to `stepsCount`. Absent when no kernel
   * pass ran (e.g. a strategy that only made direct LLM calls).
   */
  kernelIterations: Schema.optional(Schema.Number),
  confidence: Schema.Number, // 0-1
  effectiveness: Schema.optional(Schema.Number), // 0-1 (learned)
  selectedStrategy: Schema.optional(ReasoningStrategy), // for adaptive
  /**
   * Terminal judgment record (cross-cutting cascade, 2026-07-22). Computed by
   * finalizeStrategyResult on EVERY result. `enforced: false` ⇒ informational
   * (no wither configured, or judgment found nothing). Enforcement flips
   * status/output at the mint — never anywhere else.
   */
  verdict: Schema.optional(
    Schema.Struct({
      /** Did judgment alter the result (status flip / output replacement)? */
      enforced: Schema.Boolean,
      /** Grounding verdict against required tools, when requiredTools were declared. */
      groundedOnRequired: Schema.optional(Schema.Boolean),
      /** Contract requirement outcomes, when a taskContract was declared. */
      contractSatisfied: Schema.optional(Schema.Boolean),
      /**
       * Names of judgment checks that failed. Empty means clean OR
       * unjudged — the mint only pushes "grounding-on-required" when
       * `envelope.policy.fabricationGuard` is configured, so an ungrounded
       * run with no guard set also reports `failed: []`. Do not read an
       * empty array as proof the run was checked and passed.
       */
      failed: Schema.Array(Schema.String),
      /**
       * Present (and always `true`) when this pass was an AUXILIARY fragment of
       * a run — a verification retry or a post-think continuation, whose
       * grounding evidence lives in a sibling pass. Judgment is recorded but
       * never enforced on such a pass; this field is how a reader tells "clean"
       * apart from "not judged as a terminal".
       */
      auxiliaryPass: Schema.optional(Schema.Boolean),
      /** Declared repair gaps for this strategy (e.g. "per-iteration"). */
      repairGaps: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  /**
   * Namespaced, schema-typed extension slot (cross-cutting cascade Task 9,
   * DEBT-REGISTER §3). Strategy-contributed metadata fields with no
   * dedicated top-level forward at the `ExecutionEngine` boundary ride
   * here — the engine literal forwards this ONE key verbatim into
   * `TaskResult.metadata.extensions`, so future fields arrive with no
   * engine edit. Deliberately NOT a deny-list pass-through of top-level
   * `ReasoningMetadata` keys: an unenumerated top-level key still never
   * reaches `TaskResult` (that would leak internal fields onto the public
   * API surface instead of merely losing them).
   */
  extensions: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.Unknown })),
  /**
   * Keys below are the relay and strategy-extra keys the strategy substrate
   * emits (`StrategyExtras`, `kernelTerminalMetadata`). Declared here so this
   * schema is the single source: a consumer that rebuilds metadata field by
   * field (runtime `normalizeReasoningResult`) derives from it instead of
   * silently dropping a key the source schema omitted.
   */
  /** Why the run ended. Open string: values such as `budget-limit:tokens:1/0` are not in the closed core union. */
  terminatedBy: Schema.optional(Schema.String),
  /** Open-string terminal reason before narrowing (e.g. `budget-limit:tokens:1/0`). */
  rawTerminatedBy: Schema.optional(Schema.String),
  /** The kernel flagged the output as harness-authored, not model-authored. */
  harnessAuthoredOutput: Schema.optional(Schema.Boolean),
  /** Durable approval pause: the stored tool call awaiting a human decision. */
  awaitingApprovalFor: Schema.optional(
    Schema.Struct({
      gateId: Schema.String,
      toolName: Schema.String,
      args: Schema.Unknown,
      effect: Schema.optional(Schema.String),
      reason: Schema.optional(Schema.String),
      pauseReasonKind: Schema.optional(PauseReasonKindSchema),
      expiredGrant: Schema.optional(TrustGrantSchema),
      batch: Schema.optional(PendingApprovalBatchSchema),
    }),
  ),
  /** Durable interaction pause: the `request_user_input` descriptor awaiting a response. */
  awaitingInteractionFor: Schema.optional(
    Schema.Struct({
      interactionId: Schema.String,
      kind: Schema.String,
      prompt: Schema.String,
      schemaJson: Schema.String,
    }),
  ),
  /** Present when the run ended by an earned abstention. */
  abstention: Schema.optional(
    Schema.Struct({ reason: Schema.String, missing: Schema.Array(Schema.String) }),
  ),
  /** Contract criteria still unmet at the terminal. */
  outstandingCriteria: Schema.optional(Schema.Array(Schema.String)),
  /** The run stopped at its budget with partial work. */
  budgetTerminalPartial: Schema.optional(Schema.Boolean),
  /** Honesty warning on a shipped-but-unverified result. */
  verificationWarning: Schema.optional(Schema.String),
  /** The run's append-only tool/requirement ledger. */
  runLedger: Schema.optional(
    Schema.declare((u): u is RunLedger => Array.isArray(u)),
  ),
  /** Full (uncompressed) tool-result store, keyed by scratchpad key. */
  scratchpad: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.String })),
  /** Tool-call dialect the kernel last resolved (calibration learning reads it). */
  lastDialectObserved: Schema.optional(Schema.String),
  /** Set by the engine when the strategy failed and the run fell back. */
  strategyFallback: Schema.optional(Schema.Boolean),
  /** The strategy was asked for the plan alone and stopped after planning. */
  planOnly: Schema.optional(Schema.Boolean),
  /** Model calls the run made, summed over every pass. */
  llmCalls: Schema.optional(Schema.Number),
});
export type ReasoningMetadata = typeof ReasoningMetadataSchema.Type;

// ─── Reasoning Result ───

export const ReasoningResultSchema = Schema.Struct({
  strategy: ReasoningStrategy,
  steps: Schema.Array(ReasoningStepSchema),
  output: Schema.Unknown,
  metadata: ReasoningMetadataSchema,
  status: ReasoningStatus,
  /**
   * Failure detail carried up from the kernel's final failed state (e.g. the
   * `explainProviderError`-enriched "LLM stream failed at iteration N: <provider
   * 413/400 …>" message). Present only on failed/error results; lets the runtime
   * surface the real cause instead of a generic "Reasoning failed".
   */
  error: Schema.optional(Schema.String),
});
export type ReasoningResult = typeof ReasoningResultSchema.Type;

// ─── Selection Context ───

export const SelectionContextSchema = Schema.Struct({
  taskDescription: Schema.String,
  taskType: Schema.String,
  complexity: Schema.Number, // 0-1
  urgency: Schema.Number, // 0-1
  costBudget: Schema.optional(Schema.Number),
  timeConstraint: Schema.optional(Schema.Number), // ms
  preferredStrategy: Schema.optional(ReasoningStrategy),
});
export type SelectionContext = typeof SelectionContextSchema.Type;
