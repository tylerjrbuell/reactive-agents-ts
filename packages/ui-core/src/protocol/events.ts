/**
 * Versioned wire protocol between Reactive Agents server endpoints and UI
 * bindings. Additive-only after v1: never remove or repurpose a _tag.
 *
 * Base tags mirror the server's AgentStreamEvent JSON shape
 * (packages/runtime/src/stream-types.ts) — re-declared here because ui-core
 * must stay dependency-free and browser-safe.
 */
export const PROTOCOL_VERSION = 1 as const;

export type UiRunStatus =
  | "idle"
  | "streaming"
  | "awaiting-interaction"
  | "awaiting-approval"
  | "completed"
  | "error"
  | "cancelled";

export interface ResultMetadataWire {
  readonly duration?: number;
  readonly cost?: number;
  readonly tokensUsed?: number;
  readonly stepsCount?: number;
  readonly [key: string]: unknown;
}

/**
 * Wire mirror of the runtime's `TrustReceipt` (`@reactive-agents/core`) —
 * re-declared structurally because ui-core stays dependency-free. Graded
 * evidence about HOW the answer was produced; NOT a truth certificate
 * (`verdict` grades the evidence trail, not factual correctness). Loose like
 * `ResultMetadataWire` so additive server-side receipt fields (e.g. the
 * optional Task 9 `signature`) pass through without a protocol bump.
 */
export interface TrustReceiptWire {
  readonly verdict: string;
  readonly method: string;
  readonly confidence: number;
  readonly toolsUsed: readonly string[];
  readonly toolCallStats: { readonly ok: number; readonly failed: number };
  readonly modelId: string;
  readonly computedAt: number;
  readonly [key: string]: unknown;
  /**
   * Which evidence problems apply to a `partially-grounded` run (mirrors core
   * `ReceiptEvidenceGap`). Absent on every other verdict and on receipts stored before the
   * field existed; absent does not mean the run is clean.
   */
  readonly evidenceGaps?: ReadonlyArray<"unresolved-tool-failure" | "no-tool-content" | "goal-not-achieved">;
  /** Declared deliverables and whether each was produced. Present only when the run declared at least one. */
  readonly deliverables?: ReadonlyArray<{ readonly spec: string; readonly produced: boolean }>;
  /** Harness interventions on the run, in the order they fired. Present only when there was at least one. */
  readonly interventions?: ReadonlyArray<{
    readonly actor: string;
    /** `deterministic`, `model-grade` or `lexical`. */
    readonly authorityClass: string;
    readonly evidence: string;
    readonly whatChanged: string;
    /** The iteration it fired in. */
    readonly iter: number;
  }>;
  /** How the run ended (mirrors `AgentResult.terminatedBy`). */
  readonly terminatedBy?: string;
  /** The terminal verifier's verdict. Absent means the verifier did not run, which is not a pass. */
  readonly verifierVerdict?: string;
  /** `true` when the answer was replayed from the semantic cache, not produced by this run. */
  readonly replayed?: boolean;
  /** `true` when one or more tool calls in this run were refused by policy, permission, or posture. */
  readonly policyRefused?: true;
  /** Human-readable reason explaining why policy refused the action, when recorded. */
  readonly policyRefusalReason?: string;
  /** Typed failure kind surfaced on the receipt (e.g., `"refused"` when `policyRefused` is true). */
  readonly failureKind?: string;
  /** Structured per-check entries backing the receipt (verification checks or policy-refusal records). */
  readonly checks?: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly status: "pass" | "fail" | "refused";
    readonly evidence: string;
    readonly strength?: "strong" | "weak" | "none";
    readonly [key: string]: unknown;
  }>;
  /** The run this run was forked from. */
  readonly forkedFrom?: string;
  readonly configHash?: string;
  /**
   * Ed25519 signature over the receipt, present only when signing is configured
   * (`.withReceiptSigning()` or `RA_RECEIPT_KEY`). It covers the receipt, never the answer.
   */
  readonly signature?: { readonly alg: string; readonly publicKey: string; readonly sig: string };
  /**
   * Durable tool-effect recovery ledger (GH #262), passed through by the
   * server from the runtime receipt. Typed here for IntelliSense although the
   * index signature already admits it; loose pass-through unchanged.
   */
  readonly effects?: ReadonlyArray<{
    readonly toolName: string;
    readonly argsJson: string;
    readonly status: "recovered" | "ambiguous-then-replayed";
    readonly effectId: string;
    readonly iteration: number;
  }>;
}

// ── Base tags (server-originated, exist today) ────────────────────────────
export interface TextDelta {
  readonly _tag: "TextDelta";
  readonly text: string;
}
export interface StreamCompleted {
  readonly _tag: "StreamCompleted";
  readonly output: string;
  readonly metadata: ResultMetadataWire;
  readonly taskId?: string;
  readonly agentId?: string;
  readonly runId?: string;
  /** False when the run (e.g. a sub-agent) finished unsuccessfully. Absent means success. */
  readonly success?: boolean;
  /** How the run's loop ended (mirrors runtime `StreamCompleted.terminatedBy`); `"abstained"` when the agent declined. */
  readonly terminatedBy?: string;
  /**
   * The failure cause when `success` is `false` (provider error, runtime veto,
   * termination reason), never the output text. A failed or abstained run's
   * `output` is `""`; show this instead.
   */
  readonly error?: string;
  /** Set when a durable run paused (`pendingApproval` / `pendingInteraction` say for what). */
  readonly status?: "awaiting-approval" | "awaiting-interaction";
  /** Per-tool call/duration rollup (mirrors runtime `AgentStreamEvent.StreamCompleted.toolSummary`). */
  readonly toolSummary?: ReadonlyArray<{
    readonly name: string;
    readonly calls: number;
    readonly avgMs: number;
  }>;
  readonly pendingApproval?: {
    readonly runId: string;
    readonly gateId: string;
    readonly toolName: string;
    readonly args: unknown;
    /** The sub-agent asking, when the gated call runs inside one. */
    readonly subAgent?: string;
  };
  readonly pendingInteraction?: PendingInteractionWire;
  readonly abstention?: { readonly reason: string; readonly missing?: readonly string[] };
  /** The schema-valid value, when the run (or turn) had an output schema (mirrors runtime `StreamCompleted.object`). */
  readonly object?: unknown;
  /** Why no schema-valid value was produced, when the run had an output schema (mirrors runtime `objectError`). */
  readonly objectError?: string;
  /** How the structured-output pipeline got `object`, or why it failed (mirrors runtime `objectReport`). */
  readonly objectReport?: StructuredOutputReportWire;
  /**
   * Full trust receipt (Arc 1 Task 8 closure) — present on terminal
   * completions when the server runtime attaches it; absent on pause
   * completions. See {@link TrustReceiptWire}.
   */
  readonly receipt?: TrustReceiptWire;
  /** Steering messages that were queued but never applied before the run ended (mirrors runtime `StreamCompleted.unconsumedSteering`). Absent when none. */
  readonly unconsumedSteering?: UnconsumedSteeringWire;
}
/** One steering message (mirrors core `SteeringMessage`): user input queued onto a live run. */
export interface SteeringMessageWire {
  /** The `SteeringReceipt.id` of the message. */
  readonly id: string;
  /** What the user said. */
  readonly text: string;
  /** Epoch milliseconds when the message was queued. */
  readonly queuedAt: number;
}
/** Steering messages the kernel never applied (mirrors core `UnconsumedSteering`). */
export type UnconsumedSteeringWire = readonly SteeringMessageWire[];
export interface StreamError {
  readonly _tag: "StreamError";
  readonly cause: string;
}
export interface StreamCancelled {
  readonly _tag: "StreamCancelled";
  readonly reason: string;
  readonly iterationsCompleted: number;
  /** Steering messages the kernel never applied before the cancel (mirrors runtime `StreamCancelled.unconsumedSteering`). Absent when none. */
  readonly unconsumedSteering?: UnconsumedSteeringWire;
}
/**
 * The kernel applied a steering message queued with `RunHandle.steer` / `agent.steer`: the model call
 * of `iteration` is the first to see it (mirrors runtime `SteeringApplied`).
 */
export interface SteeringApplied {
  readonly _tag: "SteeringApplied";
  /** The `SteeringReceipt.id` of the message. */
  readonly id: string;
  readonly iteration: number;
}
export interface IterationProgress {
  readonly _tag: "IterationProgress";
  readonly iteration: number;
  readonly maxIterations: number;
  readonly toolsCalledThisStep?: readonly string[];
  readonly status: string;
}
export interface ToolCallStarted {
  readonly _tag: "ToolCallStarted";
  readonly toolName: string;
  readonly callId: string;
  /**
   * Arguments the tool is being called with (post-heal), when the emitter
   * carries them. Lets a UI show a long-running call before it completes.
   */
  readonly args?: unknown;
}
export interface ToolCallCompleted {
  readonly _tag: "ToolCallCompleted";
  readonly toolName: string;
  readonly callId: string;
  readonly durationMs: number;
  readonly success: boolean;
  /** Arguments the tool ran with, when the emitter carries them (density "full"). */
  readonly args?: unknown;
  /** Tool output as text (capped server-side). Present on success. */
  readonly result?: string;
  /** Failure text. Present when `success` is false. */
  readonly error?: string;
  /** Structured failure classification when `success` is false (e.g. `"refused"`). */
  readonly failureKind?: string;
  /** True iff `result`/`error` was cut by the server-side cap. */
  readonly resultTruncated?: boolean;
}
export interface ThoughtEmitted {
  readonly _tag: "ThoughtEmitted";
  readonly content: string;
  readonly iteration: number;
}
export interface ThinkingEmitted {
  readonly _tag: "ThinkingEmitted";
  readonly content: string;
  readonly iteration: number;
  readonly truncated?: boolean;
}
/**
 * Where a context-window size came from. Wire mirror of core `ContextWindowSize["source"]`
 * (ui-core has no dependencies, so it carries its own copy; keep the members in step).
 * `provider` = the exact window the provider received; `capability` = the framework's model
 * row; `declared` = the window the agent declared (`.withModel({ numCtx })`); `estimated` =
 * the framework's fallback window for a model with no known window: a guess, not a
 * measurement, so a reading built on it renders as unconfirmed.
 */
export type ContextWindowSource = "provider" | "capability" | "declared" | "estimated";

/**
 * How full the model's context window is, per LLM call (the prompt actually sent, not
 * cumulative spend). `tokensAvailable` is the window REMAINING after `tokensUsed`; the
 * total window is `tokensUsed + tokensAvailable`.
 */
export interface ContextPressure {
  readonly _tag: "ContextPressure";
  readonly tokensUsed: number;
  readonly tokensAvailable: number;
  readonly utilizationPct: number;
  readonly level: "low" | "medium" | "high" | "critical";
  readonly iteration?: number;
  /**
   * Where the window behind `tokensAvailable` and `utilizationPct` came from. `estimated`
   * means both rest on a guessed window: render the reading as unconfirmed. Absent from
   * producers that do not record it.
   */
  readonly windowSource?: ContextWindowSource;
}
/**
 * Token usage for one completed LLM call. Mirrors the runtime `TokenUsage` stream
 * variant. `tokensIn` / `tokensOut` are provider-reported halves; either is absent when
 * the provider did not report it, and `estimated` says so. Cache figures are absent when
 * the provider reported none, never fabricated.
 */
export interface TokenUsage {
  readonly _tag: "TokenUsage";
  readonly callId: string;
  readonly tokensTotal: number;
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  readonly estimated: boolean;
  readonly cacheReadTokensIn?: number;
  readonly cacheCreationTokensIn?: number;
  /**
   * Cache-adjusted billed tokens when the runtime reported them
   * (`(input - cacheRead) + output`). Absent means "not reported".
   */
  readonly billedTokens?: number;
  /**
   * Hidden-reasoning tokens when the provider broke them out. A SUBSET of
   * `tokensOut`, never additive. Absent means "not reported".
   */
  readonly reasoningTokens?: number;
  readonly model: string;
  readonly provider: string;
  readonly durationMs: number;
  /**
   * Time from request to the first streamed token, ms, when the runtime
   * measured it (`LLMRequestCompleted.firstTokenMs`). Absent for a non-streamed
   * call or a runtime that does not forward it; output speed is then a lower bound.
   */
  readonly firstTokenMs?: number;
  /**
   * Cost of this call in USD. Absent means the model's price is unknown, NOT
   * free: sum with `addCallCost`, which marks the total partial.
   */
  readonly costUsd?: number;
  /**
   * Where `costUsd` came from; `"unknown"` when no price is known (mirrors
   * core `PriceSource`). Absent on older publishers.
   */
  readonly priceSource?: "provider-reported" | "price-book" | "user" | "unknown";
  readonly iteration?: number;
}
export interface PhaseStarted {
  readonly _tag: "PhaseStarted";
  readonly phase: string;
  readonly timestamp: number;
}
export interface PhaseCompleted {
  readonly _tag: "PhaseCompleted";
  readonly phase: string;
  readonly durationMs: number;
}

/** One validation failure at a field of a structured-output extraction. */
export interface StructuredFieldErrorWire {
  /** RFC 6901 JSON Pointer to the failing field (`""` = the root value). */
  readonly path: string;
  readonly message: string;
}

/**
 * How one structured-output extraction got its value, or why it failed
 * (mirrors core `StructuredOutputReport`, re-declared structurally because
 * ui-core stays dependency-free). Layers and repair steps are open strings so
 * a newer framework's additions pass through.
 */
export interface StructuredOutputReportWire {
  readonly outcome: "success" | "failure";
  /** `native` | `prompt` | `repaired` | `coerced` | `retried`; `null` on failure. */
  readonly layer: string | null;
  /** `not-attempted` | `succeeded` | `failed` | `contract-rejected`. */
  readonly native: string;
  readonly attempts: number;
  readonly promptAttempts: number;
  readonly repairs: readonly string[];
  readonly coerced: boolean;
  readonly budgetEscalated: boolean;
  readonly fieldErrors: readonly StructuredFieldErrorWire[];
  readonly failure?: { readonly kind: string; readonly message: string };
}

/** A structured-output extraction finished (full density only). */
export interface StructuredOutputReported {
  readonly _tag: "StructuredOutputReported";
  readonly taskId: string;
  readonly strategy?: string;
  readonly report: StructuredOutputReportWire;
}

// ── New tags (this kit) ───────────────────────────────────────────────────
/** One selectable option of a choice {@link InteractionQuestionWire}. */
export interface InteractionQuestionOptionWire {
  /** Text shown to the person. */
  readonly label: string;
  /** Value reported back in the answer map when this option is picked. */
  readonly value: string;
  /** Extra explanation shown under the label. */
  readonly description?: string;
}

/**
 * One question of a structured `request_user_input` (structural copy of the runtime
 * wire shape; ui-core imports no runtime types). Answer the interaction with an
 * id-keyed map: `{ [question.id]: value }` (string, number, boolean, or string[] for
 * `multi-choice`).
 */
export interface InteractionQuestionWire {
  /** Unique within the request; the key of this question's answer. */
  readonly id: string;
  readonly prompt: string;
  readonly type: "text" | "single-choice" | "multi-choice" | "boolean" | "number";
  /** Present for the two choice types. */
  readonly options?: readonly InteractionQuestionOptionWire[];
  /** Absent means required. */
  readonly required?: boolean;
  /** Used when a non-required question is skipped. */
  readonly default?: unknown;
  /** `number`: inclusive lower bound. `multi-choice`: fewest picks. */
  readonly min?: number;
  /** `number`: inclusive upper bound. `multi-choice`: most picks. */
  readonly max?: number;
  /** `text`: longest accepted answer. */
  readonly maxLength?: number;
  /** Choice questions: a free-text value outside `options` is accepted. */
  readonly allowOther?: boolean;
}

export interface PendingInteractionWire {
  readonly runId: string;
  readonly interactionId: string;
  readonly kind: "form" | "choice" | "confirmation";
  readonly prompt: string;
  readonly schema: unknown;
  /** Typed questions of a structured call; absent for a legacy `kind` + `schema` request. */
  readonly questions?: readonly InteractionQuestionWire[];
}
export interface RunAttached {
  readonly _tag: "RunAttached";
  readonly runId: string;
  readonly status: string;
  readonly resumeCursor: number;
  readonly protocolVersion: number;
}
export interface InteractionRequested extends PendingInteractionWire {
  readonly _tag: "InteractionRequested";
}
export interface ApprovalRequested {
  readonly _tag: "ApprovalRequested";
  readonly runId: string;
  /** Identifies this request: parallel sub-agents share `runId`, so answer with `gateId` to target one. */
  readonly gateId: string;
  readonly toolName: string;
  readonly args: unknown;
  /** The sub-agent asking (its name) when the gated call runs inside one; absent for the agent's own calls. */
  readonly subAgent?: string;
  /** Structured reason why this call paused for human approval. */
  readonly pauseReasonKind?:
    | "mcp-untrusted-readonly-hint"
    | "mcp-unannotated"
    | "mcp-annotations-changed"
    | "shell-unknown-runner"
    | "grant-expired"
    | "write"
    | "destructive";
  /** Classified tool effect (`read`, `write`, `destructive`, `unknown`), when known. */
  readonly effect?: string;
  /** Human-readable explanation of why approval is required. */
  readonly reason?: string;
  /** Grouped batch of gated calls paused within the same iteration. */
  readonly batch?: {
    readonly batchId: string;
    readonly iteration: number;
    readonly items: readonly {
      readonly gateId: string;
      readonly toolCallId?: string;
      readonly toolName: string;
      readonly args: unknown;
      readonly effect?: string;
      readonly reason?: string;
      readonly pauseReasonKind?:
        | "mcp-untrusted-readonly-hint"
        | "mcp-unannotated"
        | "mcp-annotations-changed"
        | "shell-unknown-runner"
        | "grant-expired"
        | "write"
        | "destructive";
      readonly expiredGrantId?: string;
      readonly callsUsed?: number;
      readonly maxCalls?: number;
    }[];
  };
  /** Expired grant id when `pauseReasonKind === "grant-expired"`. */
  readonly expiredGrantId?: string;
  /** Calls already consumed on `expiredGrantId`. */
  readonly callsUsed?: number;
  /** Call limit on `expiredGrantId`. */
  readonly maxCalls?: number;
  /** Optional `answer-for-me` judge escalation rationale. */
  readonly judgeRationale?: string;
  /** Optional server-computed TrustGrant suggestions for split-button rendering. */
  readonly suggestedGrants?: readonly import("../cards/trust-approval.js").ApprovalGrantOption[];
}
export interface RunPaused {
  readonly _tag: "RunPaused";
  readonly runId: string;
  readonly reason: "awaiting-interaction" | "awaiting-approval";
}
/** The verb a host called on a live run (mirrors the runtime's `RunControlKind`). */
export type RunControlKindWire = "pause" | "stop" | "terminate";
/**
 * A `pause()`, `stop()` or `terminate()` on the run was called and changed its status. Pairs with one later
 * {@link RunControlApplied} of the same `kind` and `requestedAt`.
 */
export interface RunControlRequested {
  readonly _tag: "RunControlRequested";
  readonly kind: RunControlKindWire;
  /** Epoch ms when the verb was called. */
  readonly requestedAt: number;
}
/**
 * The run honoured a {@link RunControlRequested}: pause when it froze, stop when the loop took its stop exit,
 * terminate when in-flight work was interrupted. Always arrives before the stream's terminal event.
 */
export interface RunControlApplied {
  readonly _tag: "RunControlApplied";
  readonly kind: RunControlKindWire;
  /** Epoch ms of the matching request. */
  readonly requestedAt: number;
  /** Epoch ms when the run honoured it. */
  readonly appliedAt: number;
  /** `appliedAt - requestedAt`. */
  readonly latencyMs: number;
}
export interface Abstained {
  readonly _tag: "Abstained";
  readonly reason: string;
  readonly missing?: readonly string[];
}
export interface CostDelta {
  readonly _tag: "CostDelta";
  readonly tokens: number;
  readonly usd: number;
}
export interface LimitExceeded {
  readonly _tag: "LimitExceeded";
  readonly kind: "rateLimit" | "budget" | "concurrency" | "anonymous";
  readonly retryAfterMs?: number;
}

// ── Reserved / forward-compat tags ────────────────────────────────────────
// ObjectDelta/UiTreeDelta/StepEvent: declared for forward-compat, NOT emitted
// in v1. TrustEvent graduated out of "reserved" in Arc 1 Task 8 — it IS
// emitted (alongside StreamCompleted) starting this version.
//
// WAVE 1 RECORDED DECISION (Local-Tier Reliability, 2026-10-13): the
// provider-level `thinking_delta` StreamEvent added to
// `@reactive-agents/llm-provider`'s union is DELIBERATELY NOT mirrored onto
// this wire protocol. Reason: this protocol mirrors the runtime's
// `AgentStreamEvent` (packages/runtime/src/stream-types.ts), not the
// provider's StreamEvent union — provider thinking is consumed SERVER-side by
// the reasoning kernel (think.ts `providerThinking`/`rescueFromThinking`,
// dispatch 1.3) and never crosses the SSE boundary here. Surfacing internal
// reasoning to browsers would be a separate product/privacy decision
// requiring an `AgentStreamEvent` tag first (runtime-side). The #188
// three-way-binding divergence class is pinned instead by the bindings parity
// test (packages/react/tests/stream-parity.test.tsx), which feeds the three
// bindings an identical fixture INCLUDING an unknown forward-compat tag and
// asserts they stay behaviorally equivalent — so any future wire field
// addition (thinking included) has a pre-existing divergence tripwire.
export interface ObjectDelta {
  readonly _tag: "ObjectDelta";
  readonly partial: unknown;
}
export interface UiTreeDelta {
  readonly _tag: "UiTreeDelta";
  readonly partial: unknown;
}
/**
 * Trust receipt summary (Arc 1 Task 8) — emitted alongside `StreamCompleted`
 * on every run. `verdict`/`confidence` mirror `TrustReceipt` (see
 * `@reactive-agents/core`); NOT a truth certificate — grades the evidence
 * trail, not factual correctness.
 *
 * `claimId`/`sources` are reserved for a future per-claim grounding-check
 * variant of this tag and are NOT populated by the run-level receipt event
 * shipped in v1 — kept optional so a future producer can add them without
 * another breaking shape change.
 */
export interface TrustEvent {
  readonly _tag: "TrustEvent";
  readonly verdict: string;
  readonly confidence: number;
  readonly claimId?: string;
  readonly sources?: readonly string[];
}
/**
 * Evidence behind an inferred checklist row (mirror of core `ChecklistEvidenceRef`).
 * Deterministic ledger match, never model judgment.
 */
export interface ChecklistEvidenceWire {
  /** Ledger `seq` of the evidence entry. */
  readonly seq: number;
  readonly kind: "tool-result" | "artifact" | "requirement";
  /** Short human-readable description of the matched evidence. */
  readonly detail: string;
}

/** Wire mirror of core `ChecklistRow` (structural; ui-core is dependency-free). */
export interface ChecklistRowWire {
  readonly id: string;
  readonly kind: "requirement" | "advisory";
  readonly title: string;
  readonly status: "pending" | "in_progress" | "done" | "blocked";
  readonly reason?: string;
  /**
   * Advisory rows only. `"inferred"` = marked done from ledger evidence, not by the agent/user;
   * `"plan"` = a strategy plan step whose status the harness tracks.
   * Absent (older snapshots/servers) means `"explicit"`.
   */
  readonly source?: "explicit" | "inferred" | "plan";
  /** Present only when `source === "inferred"`. */
  readonly evidence?: ChecklistEvidenceWire;
}

/** Wire mirror of core `ChecklistGroup`; `children` are sub-agent runs. */
export interface ChecklistGroupWire {
  readonly key: string;
  readonly label: string;
  readonly rows: readonly ChecklistRowWire[];
  readonly requirements: { readonly done: number; readonly total: number };
  readonly advisory: { readonly done: number; readonly total: number };
  readonly activeAdvisoryIds: readonly string[];
  readonly children: readonly ChecklistGroupWire[];
  readonly live?: boolean;
}

/** Wire mirror of core `ChecklistSnapshot`. Done-ness is `root.requirements` only. */
export interface ChecklistSnapshotWire {
  readonly root: ChecklistGroupWire;
  readonly lastSeq: number;
}

/**
 * Checklist changed (requirement gate truth + advisory todo items). Additive
 * tag: the snapshot with the highest `lastSeq` wins in `RunState.checklist`.
 */
export interface ChecklistUpdated {
  readonly _tag: "ChecklistUpdated";
  readonly checklist: ChecklistSnapshotWire;
  readonly iteration: number;
}
/** Status of one plan step (mirrors core `PlanStepStatus`). `skipped` = resolved without being done. */
export type PlanStepStatusWire = "pending" | "in-progress" | "done" | "skipped";

/** Who authored a plan (mirrors core `PlanSource`). */
export type PlanSourceWire = "model" | "harness-derived" | "user-edited";

/** One plan step (mirrors core `PlanStep`). `tool` is the tool the step expects to use. */
export interface PlanStepWire {
  readonly id: string;
  readonly title: string;
  readonly tool?: string;
  readonly status: PlanStepStatusWire;
}

/** A planning recon result (mirrors core `PlanFinding`): a tool the planner ran and what it learned. */
export interface PlanFindingWire {
  readonly id: string;
  readonly tool: string;
  readonly summary: string;
  readonly at?: number;
}

/** A plan: a goal and its ordered steps (mirrors core `Plan`). */
export interface PlanWire {
  readonly id: string;
  readonly goal: string;
  readonly steps: readonly PlanStepWire[];
  readonly createdAt: number;
  readonly source: PlanSourceWire;
  /** Recon findings recorded while planning, when any. */
  readonly findings?: readonly PlanFindingWire[];
}

/**
 * A plan was recorded (mirrors core `PlanRecorded`: `agent.plan()`, a model-written plan or a
 * user edit). Carried by run-event logs and the server's plan routes, not by the SSE stream.
 */
export interface PlanRecordedWire {
  readonly _tag: "PlanRecorded";
  readonly planId: string;
  readonly steps: readonly PlanStepWire[];
  readonly source: PlanSourceWire;
  readonly agentId?: string;
  readonly taskId?: string;
  readonly timestamp: number;
}

/** One plan step changed status (mirrors core `PlanStepStatusChanged`). Never emitted for `from === to`. */
export interface PlanStepStatusChangedWire {
  readonly _tag: "PlanStepStatusChanged";
  readonly planId: string;
  readonly stepId: string;
  readonly from: PlanStepStatusWire;
  readonly to: PlanStepStatusWire;
  readonly agentId?: string;
  readonly taskId?: string;
  readonly timestamp: number;
}

/** A chat session's mode changed (mirrors core `ChatModeChanged`). Always `from !== to`. */
export interface ChatModeChangedWire {
  readonly _tag: "ChatModeChanged";
  readonly sessionId: string;
  readonly from: "plan" | "execute";
  readonly to: "plan" | "execute";
  readonly timestamp: number;
}

/**
 * The shared exit gate judged a "done" claim and did not simply accept it
 * (mirrors runtime `ExitGateDecision`). The same event for every strategy:
 * `repair` = one more attempt aimed at what is outstanding; `handoff` = the run
 * ends partial and names what is unfinished; `accept-unfinished` = accepted
 * with items still outstanding (nothing left to work with).
 */
export interface ExitGateDecision {
  readonly _tag: "ExitGateDecision";
  readonly decision: "repair" | "handoff" | "accept-unfinished";
  readonly outstanding: readonly string[];
  readonly iteration: number;
}
/** Identity of the descendant run a {@link SubAgentActivity} belongs to (mirrors runtime `SubAgentRunInfo`). */
export interface SubAgentRunInfoWire {
  /** Stable per-child key (the child's task id). Never changes mid-run; the block key. */
  readonly key: string;
  /** Best-known child run id. May differ between early and later chunks of the same child. */
  readonly runId: string;
  /** The spawner's run id (the root task id for direct children). */
  readonly parentRunId?: string;
  /** Delegation depth: 1 for a direct child of the root. */
  readonly depth: number;
  /** Child display name. */
  readonly name: string;
}
/** A descendant run's stream event wrapped once, flat on the parent stream (mirrors runtime `SubAgentActivity`). */
export interface SubAgentActivity {
  readonly _tag: "SubAgentActivity";
  readonly run: SubAgentRunInfoWire;
  readonly event: UiStreamEvent;
}
export interface StepEvent {
  readonly _tag: "StepEvent";
  readonly step: unknown;
}

export type UiStreamEvent =
  | TextDelta
  | StreamCompleted
  | StreamError
  | StreamCancelled
  | SteeringApplied
  | IterationProgress
  | ToolCallStarted
  | ToolCallCompleted
  | ThoughtEmitted
  | ThinkingEmitted
  | ContextPressure
  | TokenUsage
  | PhaseStarted
  | PhaseCompleted
  | RunAttached
  | InteractionRequested
  | ApprovalRequested
  | StructuredOutputReported
  | RunPaused
  | RunControlRequested
  | RunControlApplied
  | Abstained
  | CostDelta
  | LimitExceeded
  | ObjectDelta
  | UiTreeDelta
  | TrustEvent
  | ChecklistUpdated
  | ExitGateDecision
  | SubAgentActivity
  | StepEvent;

/** Journal-stamped variant: server assigns a monotonic per-run sequence. */
export type SeqStamped<E> = E & { readonly seq?: number };

const TERMINAL_TAGS: ReadonlySet<UiStreamEvent["_tag"]> = new Set([
  "StreamCompleted",
  "StreamError",
  "StreamCancelled",
  "LimitExceeded",
]);

export const isTerminalEvent = (e: UiStreamEvent): boolean => TERMINAL_TAGS.has(e._tag);

/** Parse one SSE `data:` payload. Returns null for anything not a tagged event. */
export const parseUiStreamEvent = (raw: string): UiStreamEvent | null => {
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === "object" &&
      value !== null &&
      "_tag" in value &&
      typeof (value as { _tag: unknown })._tag === "string"
    ) {
      return value as UiStreamEvent;
    }
    return null;
  } catch {
    return null;
  }
};
