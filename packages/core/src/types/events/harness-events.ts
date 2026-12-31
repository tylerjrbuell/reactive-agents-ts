import type {
  LlmCallPurpose,
} from "../llm-purpose.js";
import type { ContentPartSummary } from "../content.js";
import type { ContextAttribution, ContextWindowSize, ToolSchemaManifest, ToolSurfaceAllocation } from "../context-attribution.js";
import type { PlanFinding, PlanSource, PlanStep, PlanStepStatus } from "../plan.js";
import type { StructuredAttemptReport } from "../structured-attempt.js";
import type { ProviderTimingsReport } from "../provider-timings.js";
import type { StructuredOutputReport } from "../structured-output-report.js";
import type { PromptFragmentId, PromptFragmentSlot, PromptFragmentStatus } from "../prompt-fragment.js";

/** A requirement/deliverable ref on `ContractCompiledEmitted`, with typed provenance. */
export interface ContractRefEvent {
  readonly id: string;
  readonly kind: string;
  readonly provenance?: {
    readonly source: "task-text" | "required-tools" | "task-contract" | "floor";
    /** Half-open `[start, end)` offset into the ORIGINAL task string (task-text only). */
    readonly span?: { readonly start: number; readonly end: number };
  };
}

/** Strategy switching, streaming, silent-failure and diagnostic/signal events. */
export type HarnessAgentEvent =
  // ─── Strategy switching events (from @reactive-agents/reasoning) ───
  | {
      /**
       * A strategy switch evaluator ran and produced a recommendation.
       * Fired regardless of whether the evaluator decided to switch — allows
       * observing "evaluator ran but decided not to switch" scenarios.
       */
      readonly _tag: "StrategySwitchEvaluated";
      /** Unique task identifier */
      readonly taskId: string;
      /** Whether the evaluator recommends switching */
      readonly shouldSwitch: boolean;
      /** Strategy the evaluator recommends switching to (empty string if shouldSwitch is false) */
      readonly recommendedStrategy: string;
      /** Brief explanation from the evaluator */
      readonly reasoning: string;
      /** Unix timestamp in milliseconds */
      readonly timestamp: number;
    }
  | {
      /**
       * A strategy switch actually occurred.
       * Fired when the kernel transitions from one reasoning strategy to another.
       */
      readonly _tag: "StrategySwitched";
      /** Unique task identifier */
      readonly taskId: string;
      /** Strategy name being switched from */
      readonly from: string;
      /** Strategy name being switched to */
      readonly to: string;
      /** Human-readable reason for the switch */
      readonly reason: string;
      /** Unix timestamp in milliseconds */
      readonly timestamp: number;
      /** Iteration the switch happened at, when the emitter carries it. */
      readonly iteration?: number;
    }
  | {
      /**
       * An intervention handler fired and produced one or more state patches.
       * Fired from reactive-observer after the dispatcher applies a patch.
       */
      readonly _tag: "InterventionDispatched";
      /** Unique task identifier */
      readonly taskId: string;
      /** Kernel iteration at which the intervention fired */
      readonly iteration: number;
      /** The ControllerDecision type that triggered the handler (e.g. "early-stop") */
      readonly decisionType: string;
      /** The KernelStatePatch kind produced by the handler */
      readonly patchKind: string;
      /** Estimated cost of applying the patch */
      readonly cost: {
        readonly tokensEstimated: number;
        readonly latencyMsEstimated: number;
      };
      /** Handler-provided telemetry (e.g. compression ratio, strategy names) */
      readonly telemetry: Record<string, unknown>;
    }
  | {
      /**
       * A decision was suppressed by the dispatcher gating logic.
       * Fired from reactive-observer for each entry in DispatchResult.skipped.
       */
      readonly _tag: "InterventionSuppressed";
      /** Unique task identifier */
      readonly taskId: string;
      /** Kernel iteration at which suppression occurred */
      readonly iteration: number;
      /** The ControllerDecision type that was suppressed */
      readonly decisionType: string;
      /** Why it was suppressed */
      readonly reason:
        | "below-entropy-threshold"
        | "below-iteration-threshold"
        | "over-budget"
        | "max-fires-exceeded"
        | "mode-advisory"
        | "mode-off"
        | "no-handler";
    }
  | {
      /**
       * Published before an LLM call when Intelligent Context Synthesis produced
       * the messages for this iteration (full observability of model input).
       */
      readonly _tag: "ContextSynthesized";
      readonly taskId: string;
      readonly agentId: string;
      readonly iteration: number;
      readonly synthesisPath: "fast" | "deep" | "custom";
      readonly synthesisReason: string;
      readonly taskPhase: string;
      readonly estimatedTokens: number;
      readonly messages: readonly {
        readonly role: string;
        readonly content: string | null;
      }[];
      readonly signalsSnapshot: {
        readonly entropy: number | undefined;
        readonly trajectoryShape: string | undefined;
        readonly tier: string;
        readonly requiredTools: readonly string[];
        readonly toolsUsed: readonly string[];
        readonly iteration: number;
        readonly lastErrors: readonly string[];
      };
    }
  // ─── Streaming events ───
  | {
      /**
       * Agent stream started.
       * Fired at the beginning of agent.runStream() execution.
       */
      readonly _tag: "AgentStreamStarted";
      readonly taskId: string;
      readonly agentId: string;
      readonly density: string;
      readonly timestamp: number;
    }
  | {
      /**
       * Agent stream completed.
       * Fired when the stream reaches StreamCompleted or StreamError.
       */
      readonly _tag: "AgentStreamCompleted";
      readonly taskId: string;
      readonly agentId: string;
      readonly success: boolean;
      readonly durationMs: number;
    }
  // ─── Silent-failure instrumentation (Phase 0 S0.2) ───
  | {
      /**
       * A framework site caught and swallowed an error, preserving the
       * previous `Effect.catchAll(() => Effect.void)` behaviour while making
       * the swallow observable via telemetry.
       *
       * Emitted by the `emitErrorSwallowed` helper; every replacement of a
       * silent `catchAll` in production code publishes one of these.
       */
      readonly _tag: "ErrorSwallowed";
      /**
       * Canonical site identifier, formatted as
       * `<package-name>/<relative-file>:<line>`. Line numbers reflect the
       * pre-migration source position and do not update when adjacent code
       * shifts — treat the string as a stable identifier.
       */
      readonly site: string;
      /**
       * Error discriminator — typically the caught error's `_tag` or, for
       * native `Error` instances, the constructor name. Unknown inputs
       * surface as `"UnknownError"`.
       */
      readonly tag: string;
      /** Task identifier when the swallow occurred inside a task-scoped Effect. */
      readonly taskId?: string;
      /** Short human-readable error message, when known. Not redacted. */
      readonly message?: string;
      /** Unix timestamp in milliseconds when the swallow fired. */
      readonly timestamp: number;
    }
  // ─── Diagnostic events (Sprint 3.6 — harness diagnostic system) ───
  // Together these answer the diagnostic questions a developer asks when an
  // agent run goes wrong: what did the model see, why did the verifier
  // accept/reject, which guard fired and why, what was the kernel state at
  // iteration N, and which steps were harness-injected (not model-produced).
  // Mapped 1:1 by the trace bridge layer to TraceEvent kinds for JSONL
  // recording and Cortex UI consumption.
  | {
      readonly _tag: "KernelStateSnapshotEmitted";
      readonly taskId: string;
      readonly iteration: number;
      // Mirror of KernelStatus (kernel-state.ts:25). "paused" is reserved for
      // future explicit-pause flows; the active runtime emits the other 6.
      readonly status:
        | "thinking"
        | "acting"
        | "observing"
        | "done"
        | "failed"
        | "evaluating"
        | "paused";
      readonly toolsUsed: readonly string[];
      readonly scratchpadKeys: readonly string[];
      readonly stepsCount: number;
      readonly stepsByType: Readonly<Record<string, number>>;
      readonly outputPreview: string | null;
      readonly outputLen: number;
      readonly messagesCount: number;
      readonly tokens: number;
      readonly cost: number;
      readonly llmCalls: number;
      readonly terminatedBy: string | undefined;
      readonly pendingGuidance: Record<string, unknown> | undefined;
      readonly timestamp: number;
      /** Set iff terminatedBy is set; structured rationale (v0.11.x). */
      readonly terminationRationale?: import("../rationale.js").Rationale;
      /**
       * Identifier for the outer-loop site emitting the snapshot (HS-113 / E2).
       * Strategies that delegate to `runKernel(reactKernel)` get snapshots from
       * the inner kernel automatically. Strategies with their own outer loops
       * (plan-execute, tree-of-thought, reflexion) emit at each iteration
       * boundary with a string like `"plan-execute:plan"`, `"plan-execute:reflect"`,
       * `"tree-of-thought:explore"`, `"reflexion:improve"`. Absent => standard
       * inner-kernel snapshot.
       */
      readonly outerLoopName?: string;
      /** Outer-loop iteration counter when `outerLoopName` is set (HS-113 / E2). */
      readonly outerIter?: number;
    }
  | {
      /**
       * Model self-reported an assumption (v0.11.x). Emitted by the think-phase
       * assumption detector when phrases like "I assume X because Y" appear in
       * the model's reasoning.
       */
      readonly _tag: "AssumptionRecordedEmitted";
      readonly taskId: string;
      readonly iteration: number;
      readonly timestamp: number;
      readonly assumption: string;
      readonly rationale: import("../rationale.js").Rationale;
    }
  | {
      /**
       * Curator decided to keep / drop / compress / mark-untrusted an observation
       * or scratchpad entry (v0.11.x). Pairs the curator's trustLevel work with
       * a structured rationale for post-hoc debriefs.
       */
      readonly _tag: "CuratorDecisionEmitted";
      readonly taskId: string;
      readonly iteration: number;
      readonly timestamp: number;
      readonly action: "kept" | "dropped" | "compressed" | "marked-untrusted";
      readonly targetRef: string;
      readonly rationale: import("../rationale.js").Rationale;
    }
  | {
      /**
       * Per-iteration tool-surface resolution (Overhaul Phase 2, 2026-07-07):
       * which tools the model can see/call this turn and WHY each tool in the
       * augmented set is visible, hidden, or gate-narrowed. Turns rw-9-class
       * "why is this tool invisible" diagnoses into one trace line.
       */
      readonly _tag: "ToolSurfaceResolvedEmitted";
      readonly taskId: string;
      readonly iteration: number;
      readonly timestamp: number;
      readonly visible: readonly string[];
      readonly callable: readonly string[];
      readonly reasons: readonly { readonly tool: string; readonly reason: string }[];
      /**
       * The tool schema allocator's structured decision this turn: each tool's
       * presentation (`full` | `compact` | `index`), the rule that chose it,
       * its wire tokens, and the spent/budget/overrun totals. Absent when the
       * producer predates the allocator or no allocation ran this turn.
       */
      readonly allocation?: ToolSurfaceAllocation;
    }
  | {
      /**
       * RunContract compiled at run start (meta-loop Phase 4a, 2026-07-08): the
       * typed answer to "what does DONE mean here" — the requirement + deliverable
       * set and the run horizon. Compiled ONCE and frozen; this event makes the
       * goal-compiler node of the meta-loop DAG replayable from one trace, the way
       * tool-surface-resolved made tool resolution replayable.
       */
      readonly _tag: "ContractCompiledEmitted";
      readonly taskId: string;
      readonly iteration: number;
      readonly timestamp: number;
      readonly requirements: readonly ContractRefEvent[];
      readonly deliverables: readonly ContractRefEvent[];
      readonly horizon: string;
      /** Which task slice was compiled; `historyStripped` ⇒ chat history excluded. */
      readonly currentTurn?: { readonly offset: number; readonly historyStripped: boolean };
    }
  | {
      /**
       * RunAssessment recomputed at an iteration (meta-loop Phase 5a, 2026-07-08):
       * the perception node of the meta-loop DAG. Surfaces where the run stands —
       * run phase, pace band, the one evidenceDelta progress currency, and the
       * requirement/deliverable tallies — so the contract → assessment → action
       * chain is replayable from one trace, the way contract-compiled made the
       * goal compiler replayable.
       */
      readonly _tag: "AssessmentEmitted";
      readonly taskId: string;
      readonly iteration: number;
      readonly timestamp: number;
      readonly phase: string;
      readonly band: string;
      readonly evidenceDelta: number;
      readonly requirementsSatisfied: number;
      readonly requirementsOutstanding: number;
      readonly deliverablesProduced: number;
      readonly deliverablesMissing: number;
      readonly burnRatio: number;
    }
  | {
      /**
       * The Projector rendered the LLM window (meta-loop Phase 4c, 2026-07-08):
       * the LAST node of the meta-loop DAG. Surfaces the rendered section names,
       * the refs reachable from the window (result_ref pointers / recall hints /
       * handoff seqs / requirement ids), the refs compaction dropped, and the
       * total rendered size — so the contract → assessment → projection chain is
       * replayable from one trace, the way `assessment` made perception replayable.
       */
      readonly _tag: "ProjectionRenderedEmitted";
      readonly taskId: string;
      readonly iteration: number;
      readonly timestamp: number;
      readonly sections: readonly string[];
      readonly refs: readonly string[];
      readonly droppedRefs: readonly string[];
      readonly chars: number;
      /**
       * R4 (2026-07-30) — tool-result compression detail for THIS render, so the
       * "a tool result was crushed from X to Y under budget B at window W" failure
       * class is visible in one trace/console line instead of RA_PROMPT_DUMP
       * archaeology. `window`/`tier` are the resolved capability the budgets came
       * from (the divergence signal: a 2048 window here vs a 32768 wire num_ctx
       * meant the budget/wire split that drove live fabrication, fixed 838935cb).
       * `compressions` lists only results the projector replaced with a
       * preview+ref (the interesting case); a render with none is a full-fidelity
       * turn. Optional — absent on non-assembly paths and pre-R4 replays.
       */
      readonly window?: number;
      readonly tier?: string;
      readonly compressions?: readonly {
        readonly tool: string;
        readonly rawChars: number;
        readonly shownChars: number;
        readonly budget: number;
      }[];
    }
  | {
      /**
       * Control plane resolved competing proposals into ONE action (meta-loop
       * Phase 5b, 2026-07-08, task F1): the action-selection node of the meta-loop
       * DAG. Surfaces the proposals in (source→action), the ONE action out, and
       * why — so the contract → assessment → CONTROL → action chain is replayable
       * from one trace, the way `assessment` made perception replayable.
       */
      readonly _tag: "ControlResolutionEmitted";
      readonly taskId: string;
      readonly iteration: number;
      readonly timestamp: number;
      readonly action: string;
      readonly reason: string;
      readonly proposals: readonly { readonly source: string; readonly action: string }[];
    }
  | {
      readonly _tag: "VerifierVerdictEmitted";
      readonly taskId: string;
      readonly iteration: number;
      /** Who ran the verdict: the kernel loop (default when absent) or the runtime result boundary. */
      readonly source?: "kernel" | "runtime";
      readonly action: string;
      readonly terminal: boolean;
      readonly verified: boolean;
      readonly summary: string;
      /**
       * Worst severity among the verdict's checks (`escalate` > `reject` > `warn` > `pass`).
       * `verified: false` with `severity: "warn"` means "verified with warnings, never gated":
       * readers must NOT treat it as a failure. Absent on events from producers that predate
       * this field; then fall back to `verified`.
       */
      readonly severity?: "pass" | "warn" | "reject" | "escalate";
      readonly checks: readonly {
        readonly name: string;
        readonly passed: boolean;
        readonly reason?: string;
        /**
         * This check's severity. A `warn` check has `passed: false` but is advisory only.
         * Absent when the producer predates the field; then derive from `passed`.
         */
        readonly severity?: "pass" | "warn" | "reject" | "escalate";
      }[];
      readonly timestamp: number;
    }
  | {
      readonly _tag: "GuardFiredEmitted";
      readonly taskId: string;
      readonly iteration: number;
      readonly guard: string;
      readonly outcome: "pass" | "redirect" | "terminate" | "block" | "warn";
      readonly reason: string;
      readonly metadata?: Record<string, unknown>;
      readonly timestamp: number;
    }
  | {
      /**
       * Budget signal collected at the Arbitrator per-iteration (HS-128 /
       * Audit G-A / North Star v5.0 Pillar 6). Surfaces tokensUsed / costUsd
       * against any declared limits so trace consumers can see warnings
       * before exceedance and confirm budget_exceeded fires for the right
       * reason. `status: 'exceeded'` produces an Arbitrator pre-guard verdict
       * `exit-failure` with terminatedBy='budget_exceeded'.
       */
      readonly _tag: "BudgetSignalCollectedEmitted";
      readonly taskId: string;
      readonly iteration: number;
      readonly tokensUsed: number;
      readonly costUsd: number;
      readonly tokenLimit?: number;
      readonly costLimit?: number;
      readonly status: "ok" | "warning" | "exceeded";
      readonly reason?: string;
      readonly timestamp: number;
    }
  | {
      readonly _tag: "LLMExchangeEmitted";
      readonly taskId: string;
      readonly iteration: number;
      readonly provider: string;
      readonly model: string;
      readonly requestKind: "complete" | "stream" | "completeStructured";
      readonly systemPrompt: string | undefined;
      readonly systemPromptTruncated?: boolean;
      /**
       * Untruncated character length of `systemPrompt` before any trace/wire cap.
       * Additive and optional so producers that do not measure it (or have no
       * system prompt) omit it without breaking historical trace goldens.
       */
      readonly systemPromptChars?: number;
      /**
       * Character length of the `<available_skills>` catalog block embedded in
       * the prompt for this exchange, when present. Additive and optional;
       * omitted when unavailable or not measured by the producer.
       */
      readonly availableSkillsChars?: number;
      readonly messages: readonly {
        readonly role: "system" | "user" | "assistant" | "tool";
        readonly content: string;
        readonly truncated?: boolean;
        /**
         * Summaries of the message's non-text parts (Plan 9 Phase 4 stage F).
         * Never raw bytes. Absent when the message carries text only.
         */
        readonly parts?: readonly ContentPartSummary[];
      }[];
      readonly toolSchemaNames: readonly string[];
      /**
       * What this call was FOR (see {@link LlmCallPurpose}). Set by the kernel
       * LLM gateway on every mediated call; absent on direct, un-mediated ones.
       * Carrying it here is what makes token spend attributable to a SUBSYSTEM
       * ("synthesize is 40% of spend") rather than only to a run total.
       */
      readonly purpose?: LlmCallPurpose;
      readonly temperature?: number;
      readonly maxTokens?: number;
      /**
       * Stable hash of the cacheable system-prompt prefix (W2, pre-truncation).
       * Optional so call sites that do not compute it (tests, un-mediated
       * calls) stay valid.
       */
      readonly promptPrefixHash?: string;
      /** Stable hash of the ordered wire tool surface (W2). */
      readonly toolSurfaceHash?: string;
      // ─── Context economy (2026-12-01). All optional: existing producers stay valid. ───
      /**
       * Unique id of this call within the run, allocated before the request is
       * sent. Join key for `llmCallId` on `ToolCallStarted`/`ToolCallCompleted`
       * and `SignalRenderedEmitted`. Not `LLMRequestCompleted.requestId`, which
       * repeats when one iteration makes two calls of the same kind. Absent on
       * producers that do not allocate one.
       */
      readonly callId?: string;
      /** The context window the call ran against, with its source. Absent when the producer did not resolve it. */
      readonly contextWindow?: ContextWindowSize;
      /** Per-tool wire sizes of the shipped schemas, with bodies on hash change. Absent when the producer does not measure the wire tools. */
      readonly toolSchemas?: ToolSchemaManifest;
      /**
       * The tool index text shown to the model for this call, recorded apart
       * from `systemPrompt` so the 4000-char systemPrompt cap does not hide it.
       * Absent when the call carried no tool index or the producer does not record it.
       */
      readonly toolIndex?: string;
      /**
       * Why the wire tools array differs from the previous call's in this run:
       * the trigger plus the tool names added and removed. Lets a cache-loss
       * analysis attribute a `toolSurfaceHash` change to a cause. Absent on the
       * first call, when the surface did not change, or when the producer does
       * not track it. `added` / `removed` are absent when empty or unknown.
       */
      readonly toolSurfaceChange?: {
        readonly trigger: "discover-tools" | "allocator" | "mcp-load" | "mcp-drop" | "unknown";
        readonly added?: readonly string[];
        readonly removed?: readonly string[];
      };
      /** Per-section sizes and items lost this iteration. Kernel think calls only; absent on every other call. */
      readonly context?: ContextAttribution;
      readonly response: {
        readonly content: string;
        readonly truncated?: boolean;
        readonly toolCalls?: readonly { readonly name: string; readonly arguments?: unknown }[];
        readonly stopReason?: string;
        readonly tokensIn?: number;
        readonly tokensOut?: number;
        /**
         * Structured token usage for this exchange, mirroring provider-reported
         * input/output/total token counts. Additive and optional so producers
         * emitting only `tokensIn`/`tokensOut` (or no usage) stay valid.
         */
        readonly usage?: {
          /** Prompt / input token count for this exchange, when reported. */
          readonly inputTokens?: number;
          /** Completion / output token count for this exchange, when reported. */
          readonly outputTokens?: number;
          /** Total token count for this exchange, when reported. */
          readonly totalTokens?: number;
        };
        /** Anthropic prompt-caching: tokens that wrote new cache entries (Lever 1). */
        readonly cacheCreationTokensIn?: number;
        /** Anthropic prompt-caching: tokens served from cache hits. */
        readonly cacheReadTokensIn?: number;
        readonly costUsd?: number;
        readonly durationMs?: number;
        /**
         * Thinking forensics (W1.4): chars of thinking the model produced this
         * exchange (absent = channel produced none). Pair with `thinkingPreview`
         * so rax diagnose shows what the model actually reasoned.
         */
        readonly thinkingChars?: number;
        /** W1.4 forensics: capped preview of the thinking text (same budget as other trace payloads). */
        readonly thinkingPreview?: string;
        /**
         * Set only when the LLM call FAILED: the provider error's class and
         * message. Absent on every success.
         */
        readonly error?: { readonly class: string; readonly message: string };
        /**
         * `completeStructured` only: one entry per native provider attempt the
         * call ran (count, per-attempt tokens, stop reason, thinking size).
         * Absent when the provider reported no attempt detail.
         */
        readonly attempts?: readonly StructuredAttemptReport[];
        /**
         * Server-measured load / prefill / decode / total split of this call's
         * wall time (see {@link ProviderTimingsReport}). Absent when the
         * provider reports no timings (most hosted APIs) and on exchanges
         * recorded before the field existed.
         */
        readonly timings?: ProviderTimingsReport;
      };
      readonly timestamp: number;
    }
  | {
      /**
       * A non-text part the kernel replaced with a text stub on its way to the
       * provider (Plan 9 Phase 4 stage F): audio and file parts, unsupported
       * image types, and media in tool results. Never raw bytes. The provider
       * boundary records its own degradations on its log channel.
       */
      readonly _tag: "ContentPartDegraded";
      readonly taskId: string;
      readonly iteration: number;
      readonly part: ContentPartSummary;
      readonly role: "user" | "assistant" | "tool";
      readonly reason: string;
      readonly timestamp: number;
    }
  | {
      readonly _tag: "HarnessSignalInjectedEmitted";
      readonly taskId: string;
      readonly iteration: number;
      readonly signalKind:
        | "redirect"
        | "nudge"
        | "block"
        | "completion-gap"
        | "rule-violation"
        | "dispatcher-status"
        | "loop-graceful"
        | "other";
      readonly origin: string;
      readonly contentPreview: string;
      readonly contentLen: number;
      readonly metadata?: Record<string, unknown>;
      readonly timestamp: number;
      /** Signal consumption edge (2026-10-25). */
      readonly signalId?: string;
      readonly targetTool?: string;
      readonly targetPolicy?:
        | "denied-tool-retry"
        | "alternate-tool"
        | "synthesize"
        | "required-tool"
        | "other";
    }
  | SignalRenderedEmittedEvent
  | SignalEffectEmittedEvent
  | LedgerEntryAppendedEvent
  | ChecklistInferredEvent
  | EnvironmentChangedEvent
  | ChatModeChangedEvent
  | PlanRecordedEvent
  | PlanStepStatusChangedEvent
  | PromptAssembledEvent
  | StructuredOutputReportedEvent;

/**
 * One structured-output extraction finished, with its provenance report: how
 * the value was obtained (native, prompt, repaired, coerced, retried) or why
 * extraction failed. Emitted once per extraction, success or failure.
 * Consumers: Cortex run and model pages, trace, per-model calibration.
 */
export interface StructuredOutputReportedEvent {
  readonly _tag: "StructuredOutputReported";
  /** Task the extraction ran under. */
  readonly taskId: string;
  /** Strategy that requested the extraction (e.g. `"plan-execute"`). Absent when the caller is not a strategy. */
  readonly strategy?: string;
  /** The extraction's provenance report. */
  readonly report: StructuredOutputReport;
  /** Wall-clock timestamp (ms) when the extraction finished. */
  readonly timestamp: number;
}


/**
 * A batch of RunLedger entries was appended at the kernel runner's iteration
 * boundary (Wave C.1 slice 3 — live ledger tap). `KernelHooks.onLedgerAppend`
 * fires this exactly once per entry, in ledger `seq` order, at
 * `packages/reasoning/src/kernel/loop/runner.ts` — never twice (a
 * durable-resumed run tracks how much of the ledger it already published in a
 * prior process and only publishes the delta).
 *
 * `entries` is typed structurally as `Record<string, unknown>` rather than the
 * reasoning package's `LedgerEntry` union — `@reactive-agents/core` does not
 * depend on `@reactive-agents/reasoning`. Every concrete `LedgerEntry` variant
 * (tool-invocation, tool-result, artifact, requirement, claim, verdict,
 * harness-signal, handoff, compaction-marker) structurally satisfies this
 * shape; consumers that need the narrow kinds re-import `LedgerEntry` from the
 * reasoning package and narrow on `entries[i].kind`.
 */
export interface LedgerEntryAppendedEvent {
  readonly _tag: "LedgerEntryAppended";
  readonly agentId: string;
  readonly taskId: string;
  readonly entries: ReadonlyArray<Record<string, unknown>>;
  /** Seed batch republished once at resume; incremental consumers must not re-count it. */
  readonly restored?: true;
  readonly timestamp: number;
}

/**
 * An advisory checklist item was inferred done from ledger evidence (display-side;
 * never model-visible). One event per (item, evidence) pair, emitted when it first
 * appears in a projected snapshot.
 */
export interface ChecklistInferredEvent {
  readonly _tag: "ChecklistInferred";
  readonly taskId: string;
  readonly itemId: string;
  /** Checklist group key the item lives in (`"root"` or a sub-agent path). */
  readonly groupKey: string;
  readonly evidence: {
    readonly seq: number;
    readonly kind: "tool-result" | "artifact" | "requirement";
    readonly detail: string;
  };
  readonly iteration: number;
  readonly timestamp: number;
}

/** Kinds of between-turn environment change the chat engine can detect. */
export type EnvironmentChangeKind =
  | "tools"
  | "model"
  | "thinking"
  | "skills"
  | "docs"
  | "goal"
  | "agent-control"
  | "todo-user-edit";

/**
 * The chat environment (tools, model, skills, docs, goal, to-do edits...) differs
 * from the end of the previous turn. Emitted once per turn START with a non-empty
 * diff; the rendered notice rides the run envelope to the model. Deterministic:
 * computed by snapshot diff, never by a model call.
 */
export interface EnvironmentChangedEvent {
  readonly _tag: "EnvironmentChanged";
  readonly sessionId: string;
  /** One entry per change, in stable order; `summary` is a one-line model-neutral fact. */
  readonly changes: ReadonlyArray<{
    readonly kind: EnvironmentChangeKind;
    readonly summary: string;
  }>;
  readonly timestamp: number;
}

/**
 * A chat session's mode changed (`AgentSession.setMode`). Emitted once per
 * actual change; a no-op set (`from === to`) emits nothing. The mode drives the
 * run posture of later turns, so this is the record of why posture changed
 * between turns.
 */
export interface ChatModeChangedEvent {
  readonly _tag: "ChatModeChanged";
  /** Chat session whose mode changed. */
  readonly sessionId: string;
  /** Mode before the change. */
  readonly from: "plan" | "execute";
  /** Mode after the change. Always differs from `from`. */
  readonly to: "plan" | "execute";
  readonly timestamp: number;
}

/**
 * A plan was recorded (`agent.plan()`, a model-written plan, or a user edit).
 * Emitted once per recorded plan or edit; `steps` is the full step list at that
 * moment.
 */
export interface PlanRecordedEvent {
  readonly _tag: "PlanRecorded";
  /** Id of the recorded plan. */
  readonly planId: string;
  /** Full step list at record time. */
  readonly steps: ReadonlyArray<PlanStep>;
  /** Who authored the plan. */
  readonly source: PlanSource;
  /** Recon findings carried by the plan. Absent when the plan has none. */
  readonly findings?: ReadonlyArray<PlanFinding>;
  /** Agent that recorded the plan. Absent when recorded outside an agent run. */
  readonly agentId?: string;
  /** Task the plan belongs to. Absent when recorded before a task exists. */
  readonly taskId?: string;
  /** Chat session the plan belongs to. Absent when recorded outside a session. */
  readonly sessionId?: string;
  readonly timestamp: number;
}

/**
 * One step of a plan changed status. Emitted once per actual change; a no-op
 * (`from === to`) emits nothing.
 */
export interface PlanStepStatusChangedEvent {
  readonly _tag: "PlanStepStatusChanged";
  /** Plan the step belongs to. */
  readonly planId: string;
  /** Step whose status changed. */
  readonly stepId: string;
  /** Status before the change. */
  readonly from: PlanStepStatus;
  /** Status after the change. Always differs from `from`. */
  readonly to: PlanStepStatus;
  /** Agent that ran the step. Absent when changed outside an agent run. */
  readonly agentId?: string;
  /** Task the change happened under. Absent when changed outside a task. */
  readonly taskId?: string;
  /** Chat session the change happened under. Absent when changed outside a session. */
  readonly sessionId?: string;
  readonly timestamp: number;
}

/**
 * One harness-authored fragment as sent on a turn. Hashes, not text: they
 * survive the trace recorder's message caps and cost almost nothing.
 */
export interface PromptAssembledFragment {
  /** Fragment id (`PromptFragmentDefinition.id`). */
  readonly id: PromptFragmentId;
  /** Where the fragment landed. */
  readonly slot: PromptFragmentSlot;
  /** Whether the default, an override, or nothing was sent. */
  readonly status: PromptFragmentStatus;
  /** `promptFragmentHash` of the sent content. Absent when `status` is `"disabled"`. */
  readonly hash?: string;
  /** `promptFragmentHash` of the default content, so an override is attributable to the default it replaced. */
  readonly defaultHash: string;
  /** Characters sent (0 when disabled). */
  readonly chars: number;
}

/** One tool's wire description as sent on a turn. */
export interface PromptAssembledToolDescription {
  /** Tool name as it appears on the wire. */
  readonly name: string;
  /** `promptFragmentHash` of the sent description (the empty-string hash when disabled). */
  readonly hash: string;
  /** Characters sent (0 when disabled). */
  readonly chars: number;
  /**
   * Resolution of the `tool.<name>.description` fragment. `"disabled"` means
   * the tool was still offered, with an empty description.
   */
  readonly status: PromptFragmentStatus;
}

/**
 * What harness-authored text one model request carried: every prompt fragment
 * id with its hash and override status. Emitted once per think (one LLM
 * request) by the kernel. Lets attribution tie a misread to the fragment on
 * the decisive turn without regex over recorded messages.
 */
export interface PromptAssembledEvent {
  readonly _tag: "PromptAssembled";
  readonly taskId: string;
  /** Kernel iteration of the request. */
  readonly iteration: number;
  /** Fragments sent this request, in request order (disabled ones included with `status: "disabled"`). */
  readonly fragments: ReadonlyArray<PromptAssembledFragment>;
  /** Wire tool descriptions of this request. Absent when the producer does not record them or the request had no tools. */
  readonly toolDescriptions?: ReadonlyArray<PromptAssembledToolDescription>;
  readonly timestamp: number;
}

export interface SignalRenderedEmittedEvent {
  readonly _tag: "SignalRenderedEmitted";
  readonly taskId: string;
  readonly iteration: number;
  readonly signalId: string;
  readonly renderedInIter: number;
  readonly renderedSection: "guidance";
  /**
   * `callId` of the `LLMExchangeEmitted` whose request carried the signal.
   * Absent when the producer did not allocate a call id before rendering.
   */
  readonly llmCallId?: string;
  readonly timestamp: number;
}

export interface SignalEffectEmittedEvent {
  readonly _tag: "SignalEffectEmitted";
  readonly taskId: string;
  readonly iteration: number;
  readonly signalId: string;
  readonly response: "remediated" | "ignored" | "contradicted" | "ambiguous";
  readonly observedTool?: string;
  readonly observedSubject?: string;
  readonly detail?: string;
  readonly timestamp: number;
}
