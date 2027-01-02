// File: src/kernel/utils/diagnostics.ts
//
// Diagnostic event emission helpers (Sprint 3.6 — harness diagnostic system).
//
// These helpers publish typed AgentEvents on the EventBus that the
// @reactive-agents/trace package's bridge layer maps 1:1 into TraceEvents.
// Trace events flow to:
//   - JSONL files via TraceRecorderService (read by `rax diagnose`)
//   - Cortex UI via cortex-reporter
//
// Each helper:
//   - Resolves EventBus via Effect.serviceOption (no-op when unavailable)
//   - Uses emitErrorSwallowed for publish failures (never breaks the loop)
//   - Captures truncation at boundaries to keep payloads bounded
//
// Pattern matches the existing `emitLog` and `publishReasoningStep` helpers
// already used throughout the kernel.

import { Effect } from "effect";
import type { RunContract } from "../contract/run-contract.js";
import { contentHash } from "../state/signal-ledger.js";
import { emitThinking } from "./emit-thinking.js";
import { exchangeAttribution, type ExchangeAttribution } from "./exchange-attribution.js";
import { EventBus, emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import type { Rationale, LlmCallPurpose, ContentPartSummary, StructuredAttemptReport, PriceSource, ToolSurfaceAllocation, ContextWindowSize } from "@reactive-agents/core";
import {
  truncateExchangeText,
  EXCHANGE_SYSTEM_PROMPT_MAX,
  EXCHANGE_MESSAGE_MAX,
  billedInputTokens,
  type ProviderTimings,
} from "@reactive-agents/llm-provider";

// ── KernelStateLike ─────────────────────────────────────────────────────────
// Narrow structural surface accepted by `emitKernelStateSnapshot` — only the
// fields the helper actually reads. Defined here (not in kernel-state.ts) so
// strategies and outer-loop callers (e.g. plan-execute.ts:669-688 syntheticState)
// can construct snapshot-emit-compatible shapes without casting through
// `KernelState`. The concrete `KernelState` type is structurally assignable to
// this interface, so the existing call sites in `kernel/loop/runner.ts` keep
// type-checking unchanged. (HS-113 step 3.)
export interface KernelStateLike {
  readonly status:
    | "thinking"
    | "acting"
    | "observing"
    | "done"
    | "failed"
    | "evaluating"
    | "paused";
  readonly steps: ReadonlyArray<{ readonly type: string }>;
  readonly toolsUsed: ReadonlySet<string> | ReadonlyArray<string>;
  readonly scratchpad?: ReadonlyMap<string, string>;
  readonly messages?: ReadonlyArray<unknown>;
  readonly tokens?: number;
  readonly cost?: number;
  readonly llmCalls?: number;
  readonly output?: string | null;
  readonly meta?: {
    readonly terminatedBy?: string;
    readonly terminationRationale?: Rationale;
  };
  readonly pendingGuidance?: unknown;
}

// ── Truncation budgets ───────────────────────────────────────────────────────
// Soft caps to keep trace payloads small. Truncation is signalled with a
// `truncated: true` field so consumers know the data isn't full-fidelity.

const PREVIEW_MAX = 240;
const RESPONSE_MAX = 8_000;
// Exchange-payload caps + truncation are shared with the exact-replay layer
// (llm-provider/src/exchange-projection.ts) — replay hashes live requests
// through the SAME projection, so these must never fork.
const SYSTEM_PROMPT_MAX = EXCHANGE_SYSTEM_PROMPT_MAX;
const MESSAGE_MAX = EXCHANGE_MESSAGE_MAX;
const truncate = truncateExchangeText;

function preview(text: string | null | undefined, max = PREVIEW_MAX): string {
  if (!text) return "";
  return text.length > max ? text.slice(0, max) : text;
}

const AVAILABLE_SKILLS_SPAN_RE = /<available_skills(?:\s[^>]*)?>[\s\S]*?<\/available_skills>/g;

function measureAvailableSkillsChars(systemPrompt: string | undefined): number | undefined {
  if (typeof systemPrompt !== "string") return undefined;
  const matches = systemPrompt.match(AVAILABLE_SKILLS_SPAN_RE);
  return matches ? matches.reduce((sum, span) => sum + span.length, 0) : undefined;
}

// ── KernelStateSnapshot ──────────────────────────────────────────────────────

export function emitKernelStateSnapshot(args: {
  readonly state: KernelStateLike;
  readonly taskId: string;
  readonly iteration: number;
  /** Optional outer-loop identifier (HS-113 / E2) e.g. "plan-execute:plan". */
  readonly outerLoopName?: string;
  /** Optional outer-loop iteration counter, paired with outerLoopName. */
  readonly outerIter?: number;
}): Effect.Effect<void, never> {
  const { state, taskId, iteration, outerLoopName, outerIter } = args;
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;

    // Build stepsByType count
    const stepsByType: Record<string, number> = {};
    for (const s of state.steps) {
      stepsByType[s.type] = (stepsByType[s.type] ?? 0) + 1;
    }

    const terminationRationale = state.meta?.terminationRationale;
    yield* busOpt.value
      .publish({
        _tag: "KernelStateSnapshotEmitted",
        taskId,
        iteration,
        status: state.status,
        toolsUsed: [...state.toolsUsed],
        scratchpadKeys: state.scratchpad ? [...state.scratchpad.keys()] : [],
        stepsCount: state.steps.length,
        stepsByType,
        outputPreview: state.output ? preview(state.output) : null,
        outputLen: state.output?.length ?? 0,
        messagesCount: state.messages?.length ?? 0,
        tokens: state.tokens ?? 0,
        cost: state.cost ?? 0,
        llmCalls: state.llmCalls ?? 0,
        terminatedBy: state.meta?.terminatedBy as string | undefined,
        pendingGuidance: state.pendingGuidance as Record<string, unknown> | undefined,
        timestamp: Date.now(),
        ...(terminationRationale ? { terminationRationale } : {}),
        ...(outerLoopName !== undefined ? { outerLoopName } : {}),
        ...(outerIter !== undefined ? { outerIter } : {}),
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitKernelStateSnapshot",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

// ── Rationale-bearing events (v0.11.x) ──────────────────────────────────────

export function emitAssumptionRecorded(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly assumption: string;
  readonly rationale: Rationale;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;
    yield* busOpt.value
      .publish({
        _tag: "AssumptionRecordedEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        timestamp: Date.now(),
        assumption: args.assumption,
        rationale: args.rationale,
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitAssumptionRecorded",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

export function emitCuratorDecision(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly action: "kept" | "dropped" | "compressed" | "marked-untrusted";
  readonly targetRef: string;
  readonly rationale: Rationale;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;
    yield* busOpt.value
      .publish({
        _tag: "CuratorDecisionEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        timestamp: Date.now(),
        action: args.action,
        targetRef: args.targetRef,
        rationale: args.rationale,
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitCuratorDecision",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

// ── ToolSurfaceResolved ──────────────────────────────────────────────────────

/**
 * Overhaul Phase 2 (2026-07-07): per-iteration tool-surface resolution with a
 * per-tool reason map — the rw-9 "why is this tool invisible" diagnosis as one
 * trace line instead of a debug tap.
 */
export function emitToolSurfaceResolved(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly visible: readonly string[];
  readonly callable: readonly string[];
  readonly reasons: readonly { readonly tool: string; readonly reason: string }[];
  /** The tool schema allocator's structured decision this turn (absent when none ran). */
  readonly allocation?: ToolSurfaceAllocation;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;
    yield* busOpt.value
      .publish({
        _tag: "ToolSurfaceResolvedEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        timestamp: Date.now(),
        visible: args.visible,
        callable: args.callable,
        reasons: args.reasons,
        ...(args.allocation !== undefined ? { allocation: args.allocation } : {}),
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitToolSurfaceResolved",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

// ── ContractCompiled ─────────────────────────────────────────────────────────

/**
 * Meta-loop Phase 4a (2026-07-08): the RunContract compiled at run start — the
 * goal-compiler node of the meta-loop DAG. Mirrors emitToolSurfaceResolved: one
 * trace line so the contract → assessment → action chain is replayable from a
 * single trace via `rax diagnose replay`.
 */
export function emitContractCompiled(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly contract: RunContract;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;
    const { contract } = args;
    yield* busOpt.value
      .publish({
        _tag: "ContractCompiledEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        timestamp: Date.now(),
        requirements: contract.requirements.map((r) => ({
          id: r.id,
          kind: r.kind,
          ...(r.provenance !== undefined ? { provenance: r.provenance } : {}),
        })),
        deliverables: contract.deliverables.map((d) => ({
          id: d.id,
          kind: d.kind,
          ...(d.provenance !== undefined ? { provenance: d.provenance } : {}),
        })),
        horizon: contract.horizon,
        ...(contract.currentTurn !== undefined ? { currentTurn: contract.currentTurn } : {}),
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitContractCompiled",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

// ── Assessment ───────────────────────────────────────────────────────────────

/**
 * Meta-loop Phase 5a (2026-07-08): the RunAssessment recomputed each iteration —
 * the perception node of the meta-loop DAG. Mirrors emitContractCompiled: one
 * trace line per iteration (phase, pace band, evidenceDelta, requirement +
 * deliverable tallies, burnRatio) so the contract → assessment → action chain is
 * replayable from a single trace via `rax diagnose replay`.
 */
export function emitAssessment(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly phase: string;
  readonly band: string;
  readonly evidenceDelta: number;
  readonly requirementsSatisfied: number;
  readonly requirementsOutstanding: number;
  readonly deliverablesProduced: number;
  readonly deliverablesMissing: number;
  readonly burnRatio: number;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;
    yield* busOpt.value
      .publish({
        _tag: "AssessmentEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        timestamp: Date.now(),
        phase: args.phase,
        band: args.band,
        evidenceDelta: args.evidenceDelta,
        requirementsSatisfied: args.requirementsSatisfied,
        requirementsOutstanding: args.requirementsOutstanding,
        deliverablesProduced: args.deliverablesProduced,
        deliverablesMissing: args.deliverablesMissing,
        burnRatio: args.burnRatio,
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitAssessment",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

// ── ProjectionRendered ───────────────────────────────────────────────────────

/**
 * Meta-loop Phase 4c (2026-07-08, task D1): the Projector rendered the LLM window
 * — the LAST node of the meta-loop DAG. Mirrors emitAssessment: one trace line
 * per render carrying the section names, the refs reachable from the window, the
 * refs compaction dropped, and the total rendered size — so the contract →
 * assessment → projection chain is replayable from one trace via
 * `rax diagnose replay`. The traceability half of the projector's two-way
 * contract (reachability is enforced by construction + the projection tests).
 */
export function emitProjectionRendered(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly sections: readonly string[];
  readonly refs: readonly string[];
  readonly droppedRefs: readonly string[];
  readonly chars: number;
  readonly window?: number;
  readonly tier?: string;
  readonly compressions?: readonly {
    readonly tool: string;
    readonly rawChars: number;
    readonly shownChars: number;
    readonly budget: number;
  }[];
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;
    yield* busOpt.value
      .publish({
        _tag: "ProjectionRenderedEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        timestamp: Date.now(),
        sections: args.sections,
        refs: args.refs,
        droppedRefs: args.droppedRefs,
        chars: args.chars,
        ...(args.window !== undefined ? { window: args.window } : {}),
        ...(args.tier !== undefined ? { tier: args.tier } : {}),
        ...(args.compressions !== undefined ? { compressions: args.compressions } : {}),
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitProjectionRendered",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

// ── ControlResolution ─────────────────────────────────────────────────────────

/**
 * Meta-loop Phase 5b (2026-07-08, task F1): the control plane resolved competing
 * proposals into ONE action — the action-selection node of the meta-loop DAG.
 * Mirrors emitAssessment: one trace line per resolution (the proposals in, the
 * action out, and why) so the contract → assessment → CONTROL → action chain is
 * replayable from a single trace via `rax diagnose replay`.
 */
export function emitControlResolution(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly action: string;
  readonly reason: string;
  readonly proposals: readonly { readonly source: string; readonly action: string }[];
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;
    yield* busOpt.value
      .publish({
        _tag: "ControlResolutionEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        timestamp: Date.now(),
        action: args.action,
        reason: args.reason,
        proposals: args.proposals,
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitControlResolution",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

// ── VerifierVerdict ──────────────────────────────────────────────────────────

export { emitVerifierVerdict } from "./emit-verifier-verdict.js";

// ── GuardFired ───────────────────────────────────────────────────────────────

export function emitGuardFired(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly guard: string;
  readonly outcome: "pass" | "redirect" | "terminate" | "block" | "warn";
  readonly reason: string;
  readonly metadata?: Record<string, unknown>;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;

    yield* busOpt.value
      .publish({
        _tag: "GuardFiredEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        guard: args.guard,
        outcome: args.outcome,
        reason: args.reason,
        metadata: args.metadata,
        timestamp: Date.now(),
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitGuardFired",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

// ── RequestId ────────────────────────────────────────────────────────────────

/**
 * The id that correlates `LLMRequestStarted` with `LLMRequestCompleted`.
 *
 * Derived, not minted: both bookends can compute it independently from
 * `request.traceContext`, so no id has to be threaded through the LLM service
 * boundary. Two calls of the SAME kind in the SAME iteration would collide —
 * accepted, because the kernel makes at most one call per (iteration, kind),
 * and a collision degrades to a reused span rather than a wrong one.
 */
export function deriveRequestId(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly requestKind: string;
}): string {
  return `${args.taskId}:${args.iteration}:${args.requestKind}`;
}

// ThinkingEmitted publisher lives in its own module (size bar); re-exported so
// every existing import path keeps working.
export { THINKING_EMIT_MAX, emitThinking } from "./emit-thinking.js";

// ── LLMExchange ──────────────────────────────────────────────────────────────

export function emitLLMExchange(args: ExchangeAttribution & {
  readonly taskId: string;
  readonly iteration: number;
  readonly provider: string;
  readonly model: string;
  readonly requestKind: "complete" | "stream" | "completeStructured";
  readonly systemPrompt?: string;
  /** Text-only by design: the caller (observable-llm) flattens via llm-provider's `messageContentToString`, the one flatten shared with replay hashing (it renders image blocks as placeholders from provider stage C). */
  readonly messages: readonly {
    readonly role: "system" | "user" | "assistant" | "tool";
    readonly content: string;
    /** Media summaries (stage F); never bytes. Passed through only when present. */
    readonly parts?: readonly ContentPartSummary[];
  }[];
  readonly toolSchemaNames?: readonly string[];
  /** What this call was for — carried through so the trace can attribute spend per subsystem. */
  readonly purpose?: LlmCallPurpose;
  readonly temperature?: number;
  readonly maxTokens?: number;
  /**
   * Stable hash of the cacheable system-prompt prefix (W2). Optional so call
   * sites that do not compute it (tests, un-mediated calls) stay valid.
   */
  readonly promptPrefixHash?: string;
  /** Stable hash of the ordered wire tool surface (W2). */
  readonly toolSurfaceHash?: string;
  readonly response: {
    readonly content: string;
    readonly toolCalls?: readonly { readonly name: string; readonly arguments?: unknown }[];
    readonly stopReason?: string;
    readonly tokensIn?: number;
    readonly tokensOut?: number;
    readonly totalTokens?: number; // provider total: tokensUsed when the split is unreported; surfaced on response.usage
    /** Anthropic prompt-caching: tokens that wrote new cache entries (Lever 1). */
    readonly cacheCreationTokensIn?: number;
    /** Anthropic prompt-caching: tokens served from cache hits. */
    readonly cacheReadTokensIn?: number;
    /** Hidden-reasoning tokens, a SUBSET of `tokensOut` (OpenAI-style breakdown). */
    readonly reasoningTokens?: number;
    /** Cost in USD. Absent = price unknown (never read as $0). */
    readonly costUsd?: number;
    /** Provenance of `costUsd` (provider usage `priceSource`). */
    readonly priceSource?: PriceSource;
    readonly durationMs?: number;
    /**
     * Streamed calls only: ms from request start to the first streamed output
     * delta (text, tool call, or thinking). Published on `LLMRequestCompleted`
     * only (not on the exchange), so `outputTokensPerSecond` excludes queue and
     * prefill time. Absent on non-streamed calls and on streams with no delta.
     */
    readonly firstTokenMs?: number;
    /**
     * W1.4 forensics input: the provider's RAW accumulated reasoning for this
     * exchange. NEVER published as-is — `emitLLMExchange` derives the capped
     * `thinkingChars` / `thinkingPreview` pair below and drops this string.
     */
    readonly thinking?: string;
    /**
     * Thinking size when the text is not available (`completeStructured`:
     * summed from the provider's per-attempt reports). Used only when
     * `thinking` is absent; never carries a preview.
     */
    readonly thinkingChars?: number;
    /** `completeStructured` only: one report per native provider attempt. Rides the exchange verbatim. */
    readonly attempts?: readonly StructuredAttemptReport[];
    /** Set on a FAILED call: provider error class + message (G2). Rides the exchange verbatim. */
    readonly error?: { readonly class: string; readonly message: string };
    /** Provider-measured load / prefill / decode split (llm-provider `ProviderTimings`). Rides the exchange verbatim. */
    readonly timings?: ProviderTimings;
    /** True when live `thinking_delta` chunks were already streamed as `ThinkingEmitted` events for this call. */
    readonly thinkingAlreadyEmitted?: boolean;
  };
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;

    const sys = truncate(args.systemPrompt, SYSTEM_PROMPT_MAX);
    const availableSkillsChars = measureAvailableSkillsChars(args.systemPrompt);
    const msgs = args.messages.map((m) => {
      const t = truncate(m.content, MESSAGE_MAX);
      return {
        role: m.role,
        content: t.text ?? "",
        ...(t.truncated ? { truncated: true } : {}),
        ...(m.parts !== undefined && m.parts.length > 0 ? { parts: m.parts } : {}),
      };
    });
    const respTrunc = truncate(args.response.content, RESPONSE_MAX);

    const tokensIn = typeof args.response.tokensIn === "number" ? args.response.tokensIn : undefined;
    const tokensOut = typeof args.response.tokensOut === "number" ? args.response.tokensOut : undefined;
    const totalTokens =
      typeof args.response.totalTokens === "number"
        ? args.response.totalTokens
        : tokensIn !== undefined && tokensOut !== undefined
          ? tokensIn + tokensOut
          : undefined;
    const usage =
      tokensIn !== undefined || tokensOut !== undefined || totalTokens !== undefined
        ? {
            ...(tokensIn !== undefined ? { inputTokens: tokensIn } : {}),
            ...(tokensOut !== undefined ? { outputTokens: tokensOut } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {}),
          }
        : undefined;

    // W1.4 forensics — derive the capped thinking fields onto the published
    // exchange (the full reasoning text NEVER rides onto the trace payload).
    // The cap is the EXISTING trace-budgeting constant PREVIEW_MAX (top of
    // this file) via the same preview() helper every other exchange preview
    // uses. Conditional spread: absent/empty thinking keeps the exact HEAD
    // payload shape (old exchanges byte-identical; old traces still load).
    const exchangeResponse = {
      content: respTrunc.text ?? "",
      ...(respTrunc.truncated ? { truncated: true } : {}),
      toolCalls: args.response.toolCalls,
      stopReason: args.response.stopReason,
      tokensIn: args.response.tokensIn,
      tokensOut: args.response.tokensOut,
      ...(usage !== undefined ? { usage } : {}),
      ...(typeof args.response.cacheCreationTokensIn === "number"
        ? { cacheCreationTokensIn: args.response.cacheCreationTokensIn }
        : {}),
      ...(typeof args.response.cacheReadTokensIn === "number"
        ? { cacheReadTokensIn: args.response.cacheReadTokensIn }
        : {}),
      ...(typeof args.response.reasoningTokens === "number"
        ? { reasoningTokens: args.response.reasoningTokens }
        : {}),
      costUsd: args.response.costUsd,
      durationMs: args.response.durationMs,
      ...(args.response.error !== undefined ? { error: args.response.error } : {}),
      ...(typeof args.response.thinking === "string" && args.response.thinking.length > 0
        ? {
            thinkingChars: args.response.thinking.length,
            thinkingPreview: preview(args.response.thinking),
          }
        : typeof args.response.thinkingChars === "number" && args.response.thinkingChars > 0
          ? { thinkingChars: args.response.thinkingChars }
          : {}),
      ...(args.response.attempts !== undefined && args.response.attempts.length > 0
        ? { attempts: args.response.attempts }
        : {}),
      ...(args.response.timings !== undefined ? { timings: args.response.timings } : {}),
    };

    // The two W1.4 forensics fields are declared on BOTH sides of the wire:
    // the canonical recording schema (trace/src/events.ts
    // LLMExchangeEvent.response) and, since the parent's core integration
    // commit 91e8d6006, the core `LLMExchangeEmitted` transit type. The
    // trace bridge (`normalize.ts` toTraceEvent) still copies `response`
    // VERBATIM, and the payload stays a named local so the derivation above
    // is one reviewable expression.
    yield* busOpt.value
      .publish({
        _tag: "LLMExchangeEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        provider: args.provider,
        model: args.model,
        requestKind: args.requestKind,
        systemPrompt: sys.text,
        ...(sys.truncated ? { systemPromptTruncated: true } : {}),
        ...(typeof args.systemPrompt === "string" ? { systemPromptChars: args.systemPrompt.length } : {}),
        ...(availableSkillsChars !== undefined ? { availableSkillsChars } : {}),
        messages: msgs,
        toolSchemaNames: args.toolSchemaNames ?? [],
        // Conditional spread: absent stays absent, so exchanges from
        // un-mediated calls are byte-identical to before this field existed.
        ...(args.purpose ? { purpose: args.purpose } : {}),
        temperature: args.temperature,
        maxTokens: args.maxTokens,
        ...(args.promptPrefixHash ? { promptPrefixHash: args.promptPrefixHash } : {}),
        ...(args.toolSurfaceHash ? { toolSurfaceHash: args.toolSurfaceHash } : {}),
        ...exchangeAttribution(args),
        response: exchangeResponse,
        timestamp: Date.now(),
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitLLMExchange",
            tag: errorTag(err),
          }),
        ),
      );

    if (args.response.thinkingAlreadyEmitted !== true) {
      yield* emitThinking({ taskId: args.taskId, iteration: args.iteration, thinking: args.response.thinking });
    }

    // LLMRequestCompleted had NINE consumers and ZERO producers before this
    // (spec finding F-1): the bench's token accumulator, both observability
    // collectors, the observe tracer, runtime.ts, and four Cortex readouts all
    // subscribed to an event nobody emitted. This is the single site that sees
    // provider, model, usage, cache figures, duration and cost together, so it
    // is the one producer. Publishing from anywhere else would recreate the
    // boundary multiplicity this program exists to remove. An unreported half
    // is unknown, not 0: it and `billedTokens` are omitted.
    const splitKnown = typeof args.response.tokensIn === "number" && typeof args.response.tokensOut === "number";
    const billed = billedInputTokens({
      inputTokens: args.response.tokensIn,
      outputTokens: args.response.tokensOut,
      cacheReadInputTokens: args.response.cacheReadTokensIn,
    });
    const rawTotal = args.response.totalTokens ?? (args.response.tokensIn ?? 0) + (args.response.tokensOut ?? 0);

    yield* busOpt.value
      .publish({
        _tag: "LLMRequestCompleted",
        taskId: args.taskId,
        requestId: deriveRequestId(args),
        model: args.model,
        provider: args.provider,
        durationMs: args.response.durationMs ?? 0,
        ...(typeof args.response.firstTokenMs === "number"
          ? { firstTokenMs: args.response.firstTokenMs }
          : {}),
        tokensUsed: rawTotal,
        ...(typeof args.response.tokensIn === "number"
          ? { tokensIn: args.response.tokensIn }
          : {}),
        ...(typeof args.response.tokensOut === "number"
          ? { tokensOut: args.response.tokensOut }
          : {}),
        cached: billed.cacheRead > 0,
        ...(typeof args.response.cacheReadTokensIn === "number"
          ? { cacheReadTokensIn: args.response.cacheReadTokensIn }
          : {}),
        ...(splitKnown ? { billedTokens: billed.billedTotal } : {}),
        ...(args.promptPrefixHash ? { promptPrefixHash: args.promptPrefixHash } : {}),
        ...(args.toolSurfaceHash ? { toolSurfaceHash: args.toolSurfaceHash } : {}),
        iteration: args.iteration,
        ...(typeof args.response.cacheCreationTokensIn === "number"
          ? { cacheCreationTokensIn: args.response.cacheCreationTokensIn }
          : {}),
        ...(typeof args.response.reasoningTokens === "number"
          ? { reasoningTokens: args.response.reasoningTokens }
          : {}),
        // Unknown price stays unknown: no estimatedCost, priceSource "unknown"
        // (core contract), so no consumer can sum it as $0.
        ...(typeof args.response.costUsd === "number" && Number.isFinite(args.response.costUsd)
          ? {
              estimatedCost: args.response.costUsd,
              ...(args.response.priceSource !== undefined && args.response.priceSource !== "unknown"
                ? { priceSource: args.response.priceSource }
                : {}),
            }
          : { priceSource: "unknown" as const }),
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitLLMRequestCompleted",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

// ── ContextPressure (uniform chokepoint emission) ──────────────────────────
//
// Emitted from the observable-llm chokepoint after every correlated LLM call so
// Cortex's context-window gauge updates in realtime for EVERY strategy path —
// including plan-execute/reflexion sub-kernel calls that run with no per-strategy
// EventBus hooks. The denominator is the resolved context window (provider-set,
// declared, capability row, or an `estimated` fallback; `windowSource` says
// which, so a guessed window renders as unconfirmed), the numerator is
// the prompt (input) tokens of that call. Same Effect.serviceOption(EventBus)
// no-op-when-absent pattern as emitLLMExchange — keeps the Layer R = never.

export function emitContextPressure(args: {
  readonly taskId: string;
  readonly tokensUsed: number;
  readonly contextWindow: number;
  /** Where `contextWindow` came from; `estimated` = a guessed window (published as unconfirmed). */
  readonly windowSource?: ContextWindowSize["source"];
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;

    const used = args.tokensUsed;
    const window = args.contextWindow;
    if (used <= 0 || window <= 0) return;

    const tokensAvailable = Math.max(0, window - used);
    const utilizationPct = Math.min(100, Math.max(0, (used / window) * 100));
    const level: "low" | "medium" | "high" | "critical" =
      utilizationPct >= 90
        ? "critical"
        : utilizationPct >= 75
          ? "high"
          : utilizationPct >= 45
            ? "medium"
            : "low";

    yield* busOpt.value
      .publish({
        _tag: "ContextPressure",
        taskId: args.taskId,
        utilizationPct,
        tokensUsed: used,
        tokensAvailable,
        level,
        ...(args.windowSource !== undefined ? { windowSource: args.windowSource } : {}),
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitContextPressure",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

// ── BudgetSignalCollected (Issue #128 — North Star v5.0 Pillar 6) ───────────
//
// Marker emit for the Arbitrator's BudgetSignal input. Surfaces tokensUsed /
// costUsd / declared limits / status each time the Arbitrator computes the
// signal, so trace consumers can see budget warnings before exceedance and
// confirm budget_exceeded fires for the right reason.

export function emitBudgetSignalCollected(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly tokensUsed: number;
  readonly costUsd: number;
  readonly tokenLimit?: number;
  readonly costLimit?: number;
  readonly status: "ok" | "warning" | "exceeded";
  readonly reason?: string;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;

    yield* busOpt.value
      .publish({
        _tag: "BudgetSignalCollectedEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        tokensUsed: args.tokensUsed,
        costUsd: args.costUsd,
        ...(args.tokenLimit !== undefined ? { tokenLimit: args.tokenLimit } : {}),
        ...(args.costLimit !== undefined ? { costLimit: args.costLimit } : {}),
        status: args.status,
        ...(args.reason !== undefined ? { reason: args.reason } : {}),
        timestamp: Date.now(),
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitBudgetSignalCollected",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

// ── SignalRendered ───────────────────────────────────────────────────────────
export function emitSignalRendered(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly signalId: string;
  readonly renderedInIter: number;
  readonly renderedSection?: "guidance";
  /** `callId` of the LLM request that carried the signal (context attribution §8). */
  readonly llmCallId?: string;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;
    yield* busOpt.value
      .publish({
        _tag: "SignalRenderedEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        signalId: args.signalId,
        renderedInIter: args.renderedInIter,
        renderedSection: args.renderedSection ?? "guidance",
        ...(args.llmCallId !== undefined ? { llmCallId: args.llmCallId } : {}),
        timestamp: Date.now(),
      })
      .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/kernel/utils/diagnostics.ts:emitSignalRendered", tag: errorTag(err) })));
  });
}

// ── SignalEffect ─────────────────────────────────────────────────────────────
export function emitSignalEffect(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly signalId: string;
  readonly response: "remediated" | "ignored" | "contradicted" | "ambiguous";
  readonly observedTool?: string;
  readonly observedSubject?: string;
  readonly detail?: string;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;
    yield* busOpt.value
      .publish({
        _tag: "SignalEffectEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        signalId: args.signalId,
        response: args.response,
        observedTool: args.observedTool,
        observedSubject: args.observedSubject,
        detail: args.detail,
        timestamp: Date.now(),
      })
      .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/kernel/utils/diagnostics.ts:emitSignalEffect", tag: errorTag(err) })));
  });
}

export function emitHarnessSignalInjected(args: {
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
  readonly content: string;
  readonly metadata?: Record<string, unknown>;
  /** Optional ledger id. When omitted, a deterministic id is derived from
   *  (taskId, iteration, content) so every emitted signal is still joinable. */
  readonly signalId?: string;
  /** Tool the signal steered toward or away from, when it named one. */
  readonly targetTool?: string;
  /** Why the signal targeted that tool (classifier family). */
  readonly targetPolicy?:
    | "denied-tool-retry"
    | "alternate-tool"
    | "synthesize"
    | "required-tool"
    | "other";
}): Effect.Effect<string, never> {
  const id =
    args.signalId ??
    `sig-${args.iteration}-${contentHash(`${args.origin}\u0000${args.content}`).slice(0, 6)}`;
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return id;

    yield* busOpt.value
      .publish({
        _tag: "HarnessSignalInjectedEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        signalKind: args.signalKind,
        origin: args.origin,
        contentPreview: preview(args.content),
        contentLen: args.content.length,
        metadata: args.metadata,
        signalId: id,
        targetTool: args.targetTool,
        targetPolicy: args.targetPolicy,
        timestamp: Date.now(),
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitHarnessSignalInjected",
            tag: errorTag(err),
          }),
        ),
      );
    return id;
  });
}
