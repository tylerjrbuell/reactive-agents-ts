// File: src/types/step.ts
import { Schema } from "effect";
import { ContentPartSchema } from "@reactive-agents/core";
import { ObservationResultSchema } from "./observation.js";

// ─── Step ID (branded string) ───

export const StepId = Schema.String.pipe(Schema.brand("StepId"));
export type StepId = typeof StepId.Type;

// ─── Step Type ───

export const StepType = Schema.Literal(
  "thought", // Thinking/reasoning
  "action", // Tool call
  "observation", // Tool result (real data from a tool execution)
  "harness_signal", // Harness-injected signal (recovery nudge, guard message, dispatcher status) — NOT model-produced data; never assembled into a deliverable
  "plan", // Planning step
  "reflection", // Self-reflection
  "critique", // Self-critique
);
export type StepType = typeof StepType.Type;

/**
 * Type predicate: is this step real model/tool output the user might see in
 * the final answer? Excludes harness-injected signals like recovery nudges,
 * guard messages, and dispatcher status updates that are routed through
 * step storage purely so think-phase prompt construction can read them.
 *
 * The deliverable assembler and the evidence-grounding corpus MUST filter
 * via this predicate. Without it, harness control strings leak into
 * user-visible output (e.g. "Task incomplete — missing_required_tool: ...").
 */
export const isUserVisibleStep = (s: { type: string }): boolean =>
  s.type !== "harness_signal";

// ─── Step Metadata ───

export const StepMetadataSchema = Schema.Struct({
  confidence: Schema.optional(Schema.Number),
  toolUsed: Schema.optional(Schema.String),
  cost: Schema.optional(Schema.Number),
  duration: Schema.optional(Schema.Number),
  observationResult: Schema.optional(ObservationResultSchema),
  /** Internal reasoning from thinking models (e.g. <think> blocks) */
  thinking: Schema.optional(Schema.String),
  /** Structured tool call data from native function calling */
  toolCall: Schema.optional(Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    arguments: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  })),
  /** Scratchpad key for auto-stored compressed tool results */
  storedKey: Schema.optional(Schema.String),
  /**
   * Scratchpad entries this observation's write moved to disk
   * (`setScratchpadBounded`). Think reports each once as a `spilled` change on
   * the next `llm-exchange` (context attribution, §8).
   */
  spilled: Schema.optional(Schema.Array(Schema.Struct({ key: Schema.String, chars: Schema.Number }))),
  /** Links an observation step back to its originating tool call for parallel batch matching */
  toolCallId: Schema.optional(Schema.String),
  /** Distilled key fact extracted from raw tool results — surfaced in the system prompt Prior work section */
  extractedFact: Schema.optional(Schema.String),
  /**
   * Plan 9 Phase 4 stage E — the typed parts of a `toolContent(...)` tool
   * result, present only when a non-text part exists. The step's `content` is
   * the text view; conversation-assembly carries these parts to the
   * tool-result message so the provider request sees the media.
   */
  contentParts: Schema.optional(Schema.Array(ContentPartSchema)),
  /**
   * Sprint 3.2 — Verifier output for this step. Attached by act.ts after
   * every effector output via defaultVerifier.verify(). Read by Arbitrator
   * (S3.3) and Reflection (S3.4) to make decisions consistent with
   * verification verdicts. Untyped here to avoid a cyclic schema import;
   * runtime callers cast to VerificationResult from
   * @reactive-agents/reasoning.
   */
  verification: Schema.optional(Schema.Unknown),
  /**
   * HS-cleanup-1 (2026-05-23) — framework instrumentation tag.
   *
   * When set, marks the step as framework-emitted scaffolding (control
   * markers like `[CRITIQUE N]`, `[TOT depth=2]`, tool-result compressed-
   * preview wrappers) that is INTERNAL to the reasoning machinery — not a
   * candidate for user-facing output. Output assembly + arbitrator skip
   * these steps when picking a final answer; verifier rejects any output
   * whose text matches a known instrumentation pattern as a producer-side
   * regression signal.
   *
   * Value is a short kind tag (`"critique-marker" | "tot-marker" | "tool-preview"`)
   * for telemetry and pattern attribution. Absence implies the step is
   * user-facing-eligible.
   */
  frameworkInstrumentation: Schema.optional(Schema.String),
  /**
   * Tool names a tools-withheld turn called anyway (refused, never run;
   * `reason/unresolved-tool-call.ts`), as the model sent them. A refused
   * non-read call stays outstanding until that tool succeeds later.
   */
  refusedCalls: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Present on an action step the harness made on its own, with no model
   * reply behind it (input prefetch). The kernel hooks copy it onto the
   * published `ToolCallStarted` / `ToolCallCompleted` as `initiator`. Absent:
   * the model requested the call.
   */
  initiator: Schema.optional(Schema.Literal("harness")),
  /**
   * Spec §5b — a harness intervention recorded on the step that carried it
   * (gate redirect, recovery nudge, guard fire, strategy switch, the piece-1
   * lexical-proposal rejection). Aggregated onto `result.receipt.interventions[]`
   * so callers can see WHAT the harness did to the run and under WHICH authority
   * class. Absence implies the step is not a control-plane intervention.
   */
  intervention: Schema.optional(
    Schema.Struct({
      /** Actor that produced the intervention (evaluator/gate/guard name). */
      actor: Schema.String,
      /** Authority class of the actor (spec §3). */
      authorityClass: Schema.Literal("deterministic", "model-grade", "lexical"),
      /** Short evidence string naming the concrete signal. */
      evidence: Schema.String,
      /** What the intervention changed about the run. */
      whatChanged: Schema.String,
      /** Run iteration at which it fired. */
      iter: Schema.Number,
    }),
  ),
  /**
   * Plan 8 item 3 — the exit gate's record of a guard / cap / early-stop
   * PROPOSAL and how the gate disposed of it (`kernel/loop/exit-gate.ts`).
   * Present only on the harness_signal step the gate appends. `outstanding`
   * names what was still unfinished when the proposal arrived.
   */
  exitGate: Schema.optional(
    Schema.Struct({
      /** The guard that proposed the exit (e.g. `stall_deliverable`, `max_iterations`). */
      proposedBy: Schema.String,
      /**
       * How the gate disposed of the proposal. `deny-once` = a guard's one
       * nudge per run; `deny` = the model's final answer denied while work is
       * outstanding (repeatable, never spends the guards' nudge).
       */
      gateDecision: Schema.Literal("accept", "deny-once", "deny", "handoff"),
      /** The terminatedBy reason the proposal carried. */
      reason: Schema.String,
      /** Unfinished items the gate found (empty on accept). */
      outstanding: Schema.Array(Schema.String),
      /**
       * What entitles each `outstanding` item to block (same order and length):
       * `declared` (caller named it), `evidence` (a literal anchor checked
       * against a receipt), `heuristic` (answer shape / a guard's own line).
       * See kernel/contract/requirement-basis.ts.
       */
      outstandingBasis: Schema.optional(Schema.Array(Schema.Literal("declared", "evidence", "heuristic"))),
      /**
       * Heuristic-basis contract items (an action inferred from task prose that
       * nothing landed). Guidance only: they never appear in `outstanding`.
       */
      advisory: Schema.optional(Schema.Array(Schema.String)),
      /**
       * The execution-outcome claims among `outstanding`, as data: `item` is the
       * claim's full outstanding text (a handoff's `outstanding` shows only the
       * claim line), `phrase` the claim as written, `tools` the executors that
       * never ran successfully. The unverified-execution-claim rule reads this,
       * never the item wording. Absent on records written before it existed.
       */
      outstandingClaims: Schema.optional(
        Schema.Array(Schema.Struct({ item: Schema.String, phrase: Schema.String, tools: Schema.Array(Schema.String) })),
      ),
      /**
       * Write-coverage targets already satisfied when this record was written.
       * Present only when the `writeCoverage` contract is active; the next soft
       * proposal compares it to see whether the run progressed since this denial.
       */
      writesSatisfied: Schema.optional(Schema.Number),
      /**
       * Present on a `deny-once` whose outstanding items are all answer-shaped
       * (no tool work left): the run's LLM-call count at the denial. The next
       * think call (`llmCalls` still equal) is the ANSWER TURN and ships with
       * no tools, so the model must write the answer (owner decision 2026-11-10).
       */
      answerTurnAt: Schema.optional(Schema.Number),
      /** Successful tool call count when `answerTurnAt` was stamped (0 => truthful zero-ok guidance). */
      okToolCalls: Schema.optional(Schema.Number),
    }),
  ),
  /**
   * GH #262 — durable-recovery marker. Present ONLY on an observation step
   * whose tool result was INJECTED from a recovered success-visible
   * `ToolEffectRecord` (crash resume: the side effect already happened and
   * committed a terminal record before the crash, re-discovered via
   * `recoveredToolEffectsSlot` and NOT re-executed) instead of from a live
   * execution. The runtime binds it into `TrustReceipt.effects[]` with status
   * "recovered". Absence ⇒ the step is a live execution.
   */
  recoveredEffect: Schema.optional(
    Schema.Struct({
      /** The framework-minted durable-effect id of the recovered record. */
      effectId: Schema.String,
      /** The provider call id the ORIGINAL (crashed) record was keyed by. */
      toolCallId: Schema.String,
    }),
  ),
  /**
   * Canonical tool-call extraction P1 (D3,
   * wiki/Architecture/Design-Specs/2026-11-03-canonical-tool-call-extraction.md).
   * Present on a thought step born from an assistant turn: how the kernel
   * resolved that turn (`kernel/capabilities/reason/assistant-turn.ts`).
   * `step.content` stays raw (steps are the system-observation record);
   * `deliverableText` is content minus the spans consumed as tool calls.
   * Read ONLY through `deliverableTextOf(step)`. Absence = legacy / non-kernel
   * step: the raw content is the deliverable view.
   */
  assistantTurn: Schema.optional(
    Schema.Struct({
      /** prose = no call; calls = calls, no residual text; mixed = calls + residual text; unresolved = call-shaped but unresolvable. */
      disposition: Schema.Literal("prose", "calls", "mixed", "unresolved"),
      /** Half-open `[start, end)` offsets into `step.content` consumed as tool calls. */
      consumedSpans: Schema.Array(Schema.Struct({ start: Schema.Number, end: Schema.Number })),
      /** Ids of the calls this turn resolved to (native or text-extracted). */
      callIds: Schema.Array(Schema.String),
      /** The deliverable view of `content` — never contains a consumed call span. */
      deliverableText: Schema.String,
      /** Where the calls came from: provider native tool_calls, text extraction, or none. */
      source: Schema.Literal("native", "text", "none"),
      /** Resolver dialect that fired (`native-fc`, `fenced-json`, `pseudo-code`, ... or `none`). */
      dialect: Schema.String,
    }),
  ),
});
export type StepMetadata = typeof StepMetadataSchema.Type;

// ─── Reasoning Step ───

export const ReasoningStepSchema = Schema.Struct({
  id: StepId,
  type: StepType,
  content: Schema.String,
  timestamp: Schema.DateFromSelf,
  metadata: Schema.optional(StepMetadataSchema),
});
export type ReasoningStep = typeof ReasoningStepSchema.Type;
