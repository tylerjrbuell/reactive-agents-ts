/**
 * Observable LLM wrapper — emits `LLMExchangeEmitted` events to EventBus on
 * every `complete()`, `stream()`, and `completeStructured()` call so observers
 * (the reasoning-stream-logger when `logModelIO` is on, the trace layer, the
 * diagnose CLI) can see EVERY direct LLM call across all 4 providers
 * (Anthropic / OpenAI / Google / Ollama) from a single chokepoint — including
 * calls outside the kernel main loop that the kernel's own `[model-io]`
 * capture misses (plan-execute analysis, reflexion critique/refine, ToT BFS).
 *
 * `emitLLMExchange` already publishes the event with truncation + EventBus
 * service-option guard; this wrapper just calls it consistently. Inner
 * LLMService remains untouched.
 *
 * Stream wrapping note: the wrapper transforms the returned `Stream` with
 * `Stream.tap` (per-event accumulation into a Ref) and `Stream.ensuring`
 * (exactly-once emission at finalization — success, failure, or interrupt).
 * The Stream's element and error types are unchanged, so callers see
 * identical events in identical order with no consumption-once issues.
 *
 * Not a double-emit with `ReasoningStepCompleted`: that's a kernel-side
 * post-processed *step* event (carries observation + entropy); this is a
 * *raw exchange* event with the system prompt, message thread, and decoded
 * response. Different schemas, different consumers, no conflict.
 *
 * Note: stream emission fires only when the caller actually consumes the
 * Stream (Stream.ensuring runs at finalization). A bound-but-never-run
 * Stream produces no event — that is correct behavior, not a bug.
 */
import { Cause, Effect, Exit, Layer, Ref, Stream } from "effect";
import type { Context } from "effect";
import {
  LLMService,
  messageContentToString,
  StructuredUsageRef,
  type CompletionRequest,
  type StructuredCompletionRequest,
  type LLMMessage,
  type ProviderTimings,
  type StreamEvent,
  type StopReason,
} from "@reactive-agents/llm-provider";
import {
  emitLLMExchange,
  emitContextPressure,
  deriveRequestId,
} from "./utils/diagnostics.js";
import { makeThinkingStreamEmitter } from "./utils/emit-thinking.js";
import { resolveContextWindowSize } from "./utils/context-window-fallback.js";
import { exchangeAttribution, newLlmCallId } from "./utils/exchange-attribution.js";
import { hashPromptPrefix,hashToolSurface } from "./utils/prefix-hash.js";
import { FiberRef } from "effect";
import {
  EventBus,
  emitErrorSwallowed,
  errorTag,
  runTaskId,
  summarizeWireContent,
  type ContentPartSummary,
  type PriceSource,
  type StructuredAttemptReport,
} from "@reactive-agents/core";
import {
  readStructuredCallReport,
  structuredExchangeFields,
  structuredCallSpend,
  hasReportedUsage,
} from "./utils/structured-call-report.js";
import { currentRunContext } from "@reactive-agents/core/internal/run-scope";
import { CurrentRunBudget, addRunSpend, applyRunSpend, callCost, noteCacheRead } from "./run-budget.js";
import { describeLlmFailure, IN_BAND_STREAM_ERROR_CLASS, type LlmFailure } from "./utils/llm-failure.js";

// Placeholder correlation values. The wrapper sits below the kernel/strategy
// layer so it cannot see taskId/iteration directly. Callers that CAN correlate
// (the kernel think-loop) snapshot taskId/iteration into the request via the
// optional `request.traceContext` field at build time — emitForRequest reads
// it when present (FiberRef-free, immune to stream-context inheritance issues).
// Calls outside the kernel loop (reflexion/ToT/plan-execute sub-calls) leave
// traceContext unset and correctly fall back to these placeholders.
const PLACEHOLDER_TASK_ID = "llm-direct";
const PLACEHOLDER_ITERATION = 0;

// Message-content flattening lives in @reactive-agents/llm-provider
// (exchange-projection.ts) so the exact-replay layer can apply the IDENTICAL
// projection when hashing live requests — record and replay must never drift.

type ExchangeRole = "system" | "user" | "assistant" | "tool";

function toExchangeMessages(
  messages: readonly LLMMessage[],
): readonly { readonly role: ExchangeRole; readonly content: string; readonly parts?: readonly ContentPartSummary[] }[] {
  return messages.map((m) => {
    const raw = m.role as string;
    const role: ExchangeRole =
      raw === "system" || raw === "user" || raw === "assistant" || raw === "tool"
        ? (raw as ExchangeRole)
        : "user";
    // Stage F: media blocks ride the exchange as summaries (never bytes). The
    // field is absent on text-only messages, so text exchanges are unchanged.
    const parts = summarizeWireContent(m.content);
    return { role, content: messageContentToString(m.content), ...(parts.length > 0 ? { parts } : {}) };
  });
}

// Structural subset of CompletionResponse — every field optional so both
// `complete` (full response) and `stream` (accumulated partial) can pass
// shape-compatible objects without unsafe casts. emitForRequest reads each
// field with optional-chaining anyway.
type PartialCompletion = {
  readonly model?: string;
  /** A provider `StopReason`, or a structured attempt's reported reason. */
  readonly stopReason?: string;
  readonly toolCalls?: readonly { readonly name: string; readonly arguments?: unknown }[];
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    /** Provider total; authoritative when the input/output split is unreported. */
    readonly totalTokens?: number;
    /** Cost in USD. Absent = price unknown, never $0. */
    readonly estimatedCost?: number;
    /** Where `estimatedCost` came from (provider usage). */
    readonly priceSource?: PriceSource;
    /** Anthropic prompt-caching: tokens that wrote new cache entries (Lever 1). */
    readonly cacheCreationInputTokens?: number;
    /** Anthropic prompt-caching: tokens served from cache hits. */
    readonly cacheReadInputTokens?: number;
    /** Hidden-reasoning tokens (a subset of `outputTokens`), when the provider breaks them out. */
    readonly reasoningTokens?: number;
  };
  /**
   * Effective parameters the provider resolved for this call (transparency).
   * `contextWindow` is the EXACT num_ctx the provider received (honors user
   * numCtx overrides) — the denominator for the ContextPressure gauge.
   */
  readonly resolvedParams?: {
    readonly contextWindow?: number;
  };
  /**
   * W1.4 — provider internal reasoning for this exchange (mirrors
   * CompletionResponse.thinking on the complete() path; accumulated from
   * thinking_delta / content_complete.thinking on the stream path). Carried
   * to `emitLLMExchange`, which caps it to a preview before it hits the trace.
   */
  readonly thinking?: string;
  /** True when live `thinking_delta` chunks were already streamed as `ThinkingEmitted` events. */
  readonly thinkingAlreadyEmitted?: boolean;
  /** `completeStructured` only: thinking size when the text itself is not available. */
  readonly thinkingChars?: number;
  /** `completeStructured` only: one report per native attempt. */
  readonly attempts?: readonly StructuredAttemptReport[];
  /** `stream` only: ms from request start to the first output delta. */
  readonly firstTokenMs?: number;
  /**
   * Server-measured load / prefill / decode split (`CompletionResponse.timings`
   * on complete(), the `usage` event on stream()). Rides the exchange verbatim;
   * absent when the provider measures none.
   */
  readonly timings?: ProviderTimings;
};

/**
 * Stream events that carry model OUTPUT (visible text, a tool call, or
 * thinking). The first one marks the end of queue + prefill time. `usage`,
 * `content_complete` and `error` are bookkeeping, not output.
 */
function isOutputDelta(event: StreamEvent): boolean {
  return (
    event.type === "text_delta" ||
    event.type === "thinking_delta" ||
    event.type === "tool_use_start" ||
    event.type === "tool_use_delta"
  );
}

/**
 * The provider label for both halves of the LLM bookend. The kernel sends
 * `model` as a bare string, so the request itself rarely names the provider;
 * the wrapped service does (`getModelConfig`, resolved once at layer build).
 * One helper so START and COMPLETED never disagree (START read "unknown" for
 * every string-model call while COMPLETED named the provider; QA 2026-11-11).
 */
function resolveProviderLabel(request: CompletionRequest, providerId: string | undefined): string {
  return (typeof request.model === "object" ? request.model?.provider : undefined) ?? providerId ?? "unknown";
}

function resolveModelLabel(
  request: CompletionRequest,
  responseModel: string | undefined,
  configuredModel: string | undefined,
): string {
  const fromRequest = typeof request.model === "string" ? request.model : request.model?.model;
  if (typeof fromRequest === "string" && fromRequest.length > 0) return fromRequest;
  if (typeof responseModel === "string" && responseModel.length > 0) return responseModel;
  if (typeof configuredModel === "string" && configuredModel.length > 0) return configuredModel;
  return "unknown";
}

/**
 * What the wrapped service knows about its provider, fixed at layer build:
 * the provider id and model id (`getModelConfig`) and the agent's declared
 * window (`.withModel({ numCtx })`), which the ContextPressure fallback passes
 * per call to the capability resolver.
 */
interface ProviderFacts {
  readonly id: string | undefined;
  readonly model: string | undefined;
  readonly userNumCtx?: number;
}

/**
 * The request as the exchange records it: with a `callId`, allocated here
 * once per call when the caller sent none (un-mediated calls), so the
 * success, stream and failure emits of one call share it. Only the emits see
 * this copy; the inner service gets the caller's request unchanged.
 */
function withCallId<R extends CompletionRequest>(request: R): R {
  if (request.traceContext?.callId !== undefined) return request;
  return { ...request, traceContext: { ...request.traceContext, callId: newLlmCallId() } };
}

function emitForRequest(
  request: CompletionRequest,
  responseContent: string,
  durationMs: number,
  kind: "complete" | "stream" | "completeStructured",
  fullResponse: PartialCompletion | undefined,
  provider: ProviderFacts,
  failure?: LlmFailure,
): Effect.Effect<void, never> {
  // Adaptive-harness wave 1 (2026-07-07): ambient fallback for correlation.
  // request.traceContext stays authoritative (record/replay hashes the request
  // shape); the run scope's RunContext catches call sites that never threaded
  // it. On a fiber hop (streams) it reads null and we degrade to the old
  // placeholder — never a wrong attribution.
  return currentRunContext.pipe(
    Effect.flatMap((ambient) =>
      emitForRequestWith(request, responseContent, durationMs, kind, fullResponse, ambient ? runTaskId(ambient) : undefined, provider, failure),
    ),
  );
}

function emitForRequestWith(
  request: CompletionRequest,
  responseContent: string,
  durationMs: number,
  kind: "complete" | "stream" | "completeStructured",
  fullResponse: PartialCompletion | undefined,
  ambientTaskId: string | undefined,
  provider: ProviderFacts,
  /** Set when the call FAILED: recorded on the exchange as `response.error` + `stopReason:"error"`. */
  failure?: LlmFailure,
): Effect.Effect<void, never> {
  const providerId = provider.id;
  // Uniform ContextPressure: emit from this single chokepoint (all strategy
  // paths flow through here, including eventBus-less plan-execute/reflexion
  // sub-kernels) when the call is correlated to a real run (traceContext.taskId
  // present — filters out aux calls like the intent classifier), the provider
  // reported prompt tokens, and a window resolves. The provider-set
  // resolvedParams.contextWindow wins (Ollama). Absent that, a hosted provider
  // falls back to its framework capability row; a model with no row uses the
  // conservative fallback window, published with windowSource "estimated" so
  // the reading renders as unconfirmed instead of not at all.
  const taskId = request.traceContext?.taskId ?? ambientTaskId;
  const tokensUsed = fullResponse?.usage?.inputTokens ?? 0;
  const resolvedModel = resolveModelLabel(request, fullResponse?.model, provider.model);
  const windowSize = resolveContextWindowSize(
    fullResponse?.resolvedParams?.contextWindow,
    typeof request.model === "object" ? (request.model?.provider ?? providerId) : providerId,
    resolvedModel === "unknown" ? undefined : resolvedModel,
    provider.userNumCtx,
  );
  const contextWindow = windowSize?.tokens ?? 0;
  const contextPressure =
    taskId !== undefined && taskId.length > 0 && tokensUsed > 0 && contextWindow > 0
      ? emitContextPressure({ taskId, tokensUsed, contextWindow, windowSource: windowSize?.source })
      : Effect.void;

  // Untruncated on purpose — see promptPrefixHash below. `request.systemPrompt`
  // is the exact value passed to `emitLLMExchange` as `systemPrompt:` (see
  // below); emitLLMExchange truncates its OWN copy at SYSTEM_PROMPT_MAX for
  // the trace payload, so this reference is the pre-truncation string.
  const systemPromptForHash = request.systemPrompt;

  return emitLLMExchange({
    taskId: request.traceContext?.taskId ?? ambientTaskId ?? PLACEHOLDER_TASK_ID,
    iteration: request.traceContext?.iteration ?? PLACEHOLDER_ITERATION,
    // The kernel sends `model` as a bare string, so the request itself never
    // names the provider. The wrapped service does (`getModelConfig`, resolved
    // once at layer build) — before this every real exchange read "unknown".
    provider: resolveProviderLabel(request, providerId),
    model: resolvedModel,
    requestKind: kind,
    systemPrompt: request.systemPrompt,
    messages: toExchangeMessages(request.messages),
    toolSchemaNames: request.tools?.map((t) => t.name),
    // W2 — hash the two cacheable prefix segments so a cacheRead=0 names its
    // own cause. The system prompt is hashed AS SENT (post-assembly), which is
    // the whole point: if the volatile tail leaked back into the cached block,
    // this hash churns and the receipt shows it.
    promptPrefixHash: hashPromptPrefix(systemPromptForHash),
    toolSurfaceHash: hashToolSurface(request.tools?.map((t) => t.name)),
    // The gateway stamps `purpose` on every mediated request; carry it onto the
    // trace so spend is attributable per SUBSYSTEM, not just per run. Before
    // this, every `llm-exchange` in a real trace read UNSTAMPED and the harness
    // could only be described as "expensive" with no composition.
    ...(request.purpose ? { purpose: request.purpose } : {}),
    // Context attribution (§8): the kernel's fields ride verbatim; the window
    // the caller resolved wins over the one resolved here.
    ...exchangeAttribution({ ...request.traceContext, contextWindow: request.traceContext?.contextWindow ?? windowSize }),
    temperature: request.temperature,
    maxTokens: request.maxTokens,
    response: {
      content: responseContent,
      toolCalls: fullResponse?.toolCalls?.map((tc) => ({
        name: tc.name,
        arguments: tc.arguments,
      })),
      stopReason: failure !== undefined ? "error" : fullResponse?.stopReason,
      ...(failure !== undefined ? { error: { class: failure.errorClass, message: failure.message } } : {}),
      tokensIn: fullResponse?.usage?.inputTokens,
      tokensOut: fullResponse?.usage?.outputTokens,
      ...(typeof fullResponse?.usage?.totalTokens === "number"
        ? { totalTokens: fullResponse.usage.totalTokens }
        : {}),
      // Lever 1 observability — surface Anthropic prompt-cache stats into the
      // trace so multi-iter cache hit rates are inspectable via `rax:diagnose`.
      ...(typeof fullResponse?.usage?.cacheCreationInputTokens === "number"
        ? { cacheCreationTokensIn: fullResponse.usage.cacheCreationInputTokens }
        : {}),
      ...(typeof fullResponse?.usage?.cacheReadInputTokens === "number"
        ? { cacheReadTokensIn: fullResponse.usage.cacheReadInputTokens }
        : {}),
      ...(typeof fullResponse?.usage?.reasoningTokens === "number"
        ? { reasoningTokens: fullResponse.usage.reasoningTokens }
        : {}),
      costUsd: fullResponse?.usage?.estimatedCost,
      ...(fullResponse?.usage?.priceSource !== undefined ? { priceSource: fullResponse.usage.priceSource } : {}),
      durationMs,
      ...(typeof fullResponse?.firstTokenMs === "number" ? { firstTokenMs: fullResponse.firstTokenMs } : {}),
      // W1.4 forensics: raw accumulated reasoning handed to emitLLMExchange,
      // which derives the capped forensics fields — the full text NEVER
      // rides onto the trace payload. Absent stays absent (byte-identical
      // exchanges on non-thinking models).
      ...(typeof fullResponse?.thinking === "string" && fullResponse.thinking.length > 0
        ? { thinking: fullResponse.thinking }
        : {}),
      ...(fullResponse?.thinkingAlreadyEmitted === true ? { thinkingAlreadyEmitted: true } : {}),
      ...(typeof fullResponse?.thinkingChars === "number" ? { thinkingChars: fullResponse.thinkingChars } : {}),
      ...(fullResponse?.attempts !== undefined ? { attempts: fullResponse.attempts } : {}),
      ...(fullResponse?.timings !== undefined ? { timings: fullResponse.timings } : {}),
    },
  }).pipe(Effect.zipRight(contextPressure));
}

/**
 * The START half of the LLM bookend (D-1). Publishes best-effort: a failure
 * to emit telemetry must never fail the model call, so this catches into the
 * existing swallow channel exactly as `emitForRequest` does.
 *
 * Mirrors `emitForRequestWith`'s taskId/iteration derivation exactly (same
 * `request.traceContext` primary + run-scope RunContext fallback, same
 * placeholders) so the START and COMPLETED halves of a call always derive the
 * SAME `deriveRequestId` id and correlate — even for calls outside the kernel
 * loop (reflexion / ToT / plan-execute sub-calls) that never thread
 * `traceContext`.
 *
 * Split into a `With` variant (explicit `ambientTaskId`, no FiberRef read) and
 * this FiberRef-reading wrapper for the SAME reason `emitForRequest` is split
 * from `emitForRequestWith`: the `stream` call site opens its span on the
 * calling fiber but closes it inside `Stream.ensuring`, which can run on a
 * DIFFERENT fiber after a hop — re-reading the FiberRef there can silently
 * return `null` even though the open-side read saw a real ambient taskId,
 * producing two different derived ids for the same call and leaving the LLM
 * span open forever (only closed attribute-less by the layer's leak-finalizer).
 * `makeObservableLLM`'s `stream` handler reads the FiberRef exactly ONCE at
 * open time and threads that captured value through to both the start emit
 * (via `emitLLMRequestStartedWith`) and the completion emit (via
 * `emitForRequestWith`), so both halves of a stream call always agree.
 */
function emitLLMRequestStartedWith(
  request: CompletionRequest,
  requestKind: "complete" | "stream" | "completeStructured",
  ambientTaskId: string | undefined,
  provider: ProviderFacts,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const ebOpt = yield* Effect.serviceOption(EventBus);
    if (ebOpt._tag === "None") return;
    const taskId =
      request.traceContext?.taskId ?? ambientTaskId ?? PLACEHOLDER_TASK_ID;
    // Untraced calls (classifier, reflexion/ToT/plan-execute sub-calls with no
    // ambient run context either) all collapse onto the SAME placeholder
    // taskId/requestId. Opening a real OTel span keyed by that shared id would
    // let each subsequent untraced call's START silently clobber the previous
    // one's still-open span in the tracer's `llmCalls` map (orphaned, leaked,
    // never closed by its own COMPLETED) — and the span could never usefully
    // attach to a workflow anyway, since `spans.workflows.get(taskId)` also
    // always misses for the placeholder. Skipping the START publish entirely
    // for the placeholder case costs nothing (no span was ever going to be
    // useful) and removes the leak. The COMPLETED emitter (`emitForRequestWith`)
    // does NOT need the same guard: it does not hold an open resource — the
    // tracer's LLMRequestCompleted handler is a no-op lookup-miss when no
    // matching open span exists, which is exactly what happens for these
    // untraced calls today (and is pinned by the "completed-only" test case).
    if (taskId === PLACEHOLDER_TASK_ID) return;
    const iteration =
      request.traceContext?.iteration ?? PLACEHOLDER_ITERATION;
    yield* ebOpt.value.publish({
      _tag: "LLMRequestStarted",
      taskId,
      requestId: deriveRequestId({ taskId, iteration, requestKind }),
      model: resolveModelLabel(request, undefined, provider.model),
      provider: resolveProviderLabel(request, provider.id),
      // contextSize is intentionally omitted here — there is no FREE way to
      // measure it before the provider call runs (a token count exists but
      // costs its own round-trip; a char/4 heuristic would be a fabricated
      // estimate presented as a measurement). The field is optional on the
      // event for exactly this reason; the COMPLETED half carries real token
      // counts.
    });
  }).pipe(
    Effect.catchAll((err) =>
      emitErrorSwallowed({
        site: "reasoning/src/kernel/observable-llm.ts:emitLLMRequestStarted",
        tag: errorTag(err),
      }),
    ),
  );
}

const emitLLMRequestStarted = (
  request: CompletionRequest,
  requestKind: "complete" | "stream" | "completeStructured",
  provider: ProviderFacts,
): Effect.Effect<void, never> =>
  // Adaptive-harness wave 1 pattern (same as `emitForRequest`): read the
  // ambient FiberRef fresh here. Safe for `complete`/`completeStructured`
  // because both start and finish on the SAME fiber (no hop) — only `stream`
  // needs the capture-once-at-open pattern (see `makeObservableLLM`).
  currentRunContext.pipe(
    Effect.flatMap((ambient) =>
      emitLLMRequestStartedWith(request, requestKind, ambient ? runTaskId(ambient) : undefined, provider),
    ),
  );

/**
 * Layer that wraps an upstream LLMService to emit `LLMExchangeEmitted` on
 * every complete/completeStructured call. Apply after rate limiting; the
 * order is: provider → rate-limited → observable.
 *
 * @param opts.userNumCtx - the agent's declared window (`.withModel({ numCtx })`).
 *   The ContextPressure fallback passes it per call to the capability
 *   resolver, so a numCtx agent on a fallback model id still gets a gauge
 *   without a process-wide capability row. Absent ⇒ unchanged behavior.
 */
export const makeObservableLLM = (
  opts?: { readonly userNumCtx?: number },
): Layer.Layer<LLMService, never, LLMService> =>
  Layer.effect(
    LLMService,
    Effect.gen(function* () {
      const inner = yield* LLMService;
      // Resolved once; a service that cannot report it degrades to "unknown".
      // Telemetry must never fail the wrapped service: a stub whose
      // getModelConfig dies degrades to "unknown" rather than breaking the layer.
      const modelConfig = yield* (inner.getModelConfig?.() ?? Effect.succeed(undefined)).pipe(
        Effect.catchAllDefect(() => Effect.succeed(undefined)),
      );
      const providerId: string | undefined = modelConfig?.provider;
      const configuredModel: string | undefined =
        typeof modelConfig?.model === "string" && modelConfig.model.length > 0
          ? modelConfig.model
          : undefined;
      const facts: ProviderFacts = { id: providerId, model: configuredModel, userNumCtx: opts?.userNumCtx };
      return {
        complete: (request) =>
          Effect.gen(function* () {
            const start = Date.now();
            const traced = withCallId(request);
            yield* emitLLMRequestStarted(request, "complete", facts);
            const response = yield* inner.complete(request).pipe(
              Effect.tapError((err) =>
                emitForRequest(traced, "", Date.now() - start, "complete", undefined, facts, describeLlmFailure(err)),
              ),
            );
            // Run-scoped budget accounting (Issue #231): feed the ambient meter
            // from the provider's authoritative usage on the complete() path.
            // An unreported half stays absent (unknown), never a 0.
            yield* addRunSpend({
              tokens:
                response.usage?.totalTokens ??
                ((response.usage?.inputTokens ?? 0) + (response.usage?.outputTokens ?? 0)),
              // Unknown price marks the run cost incomplete, never adds a $0.
              ...callCost(response.usage?.estimatedCost),
              inputTokens: response.usage?.inputTokens,
              outputTokens: response.usage?.outputTokens,
              ...(typeof response.usage?.cacheReadInputTokens === "number"
                ? { cacheReadTokens: response.usage.cacheReadInputTokens }
                : {}),
              ...(typeof response.usage?.cacheCreationInputTokens === "number"
                ? { cacheWriteTokens: response.usage.cacheCreationInputTokens }
                : {}),
              llmCalls: 1,
            });
            // Resource meter source: this call's prompt-cache reads, when reported.
            const meter = yield* FiberRef.get(CurrentRunBudget);
            if (meter) noteCacheRead(meter, response.usage);
            yield* emitForRequest(traced, response.content, Date.now() - start, "complete", response, facts);
            return response;
          }),
        completeStructured: <A>(request: StructuredCompletionRequest<A>) =>
          Effect.gen(function* () {
            const start = Date.now();
            const traced = withCallId(request);
            yield* emitLLMRequestStarted(request, "completeStructured", facts);
            // Issue #232 Gap 1 + H3 instrument gap 1 — `completeStructured`
            // returns only the parsed value; the provider reports the summed
            // usage and per-attempt detail on the per-call StructuredUsageRef.
            // Reset it first so what we read after belongs to THIS call (a path
            // that never sets it, e.g. the replay layer, reads null — not
            // stale). Never cleared after: the structured-output pipeline above
            // this wrapper reads the same value for strategy spend.
            yield* FiberRef.set(StructuredUsageRef, null);
            const result = yield* inner.completeStructured(request).pipe(
              // A failed structured call still ran (and billed) its attempts:
              // meter the reported usage and record the attempts on the error
              // exchange, so a runaway that ends in a parse failure is visible.
              Effect.tapError((err) =>
                Effect.gen(function* () {
                  const report = yield* readStructuredCallReport;
                  if (hasReportedUsage(report.usage)) yield* addRunSpend(structuredCallSpend(report.usage));
                  yield* emitForRequest(traced, "", Date.now() - start, "completeStructured", structuredExchangeFields(report), facts, describeLlmFailure(err));
                }),
              ),
            );
            // The call counts once whether or not the provider reported usage.
            const report = yield* readStructuredCallReport;
            yield* addRunSpend(structuredCallSpend(report.usage));
            // Structured result is the parsed value, not a CompletionResponse —
            // stringify for observability. The trace + diagnose layers will
            // see a JSON-ish content payload tagged completeStructured.
            const json = (() => {
              try { return JSON.stringify(result); } catch { return String(result); }
            })();
            // Usage, final stop reason, thinking size and the per-attempt split
            // ride the exchange (LLMRequestCompleted carries the real tokens;
            // the bench billed sum reads that event). Nothing reported: unchanged.
            yield* emitForRequest(
              traced,
              json,
              Date.now() - start,
              "completeStructured",
              structuredExchangeFields(report),
              facts,
            );
            return result;
          }),
        stream: (request) =>
          Effect.gen(function* () {
            const start = Date.now();
            const traced = withCallId(request);
            // Capture the ambient taskId ONCE here, on the calling fiber,
            // before `inner.stream` returns a Stream whose `Stream.ensuring`
            // finalizer may run on a different fiber. Threading this single
            // captured value into BOTH the start emit (below) and the
            // completion emit (in Stream.ensuring, via emitForRequestWith
            // instead of emitForRequest) guarantees the two bookend halves
            // derive the identical `deriveRequestId` id even when the
            // FiberRef would read `null` post-hop. See the comment on
            // `emitLLMRequestStartedWith` for the failure mode this avoids.
            const ambientRun = yield* currentRunContext;
            const ambientTaskId = ambientRun ? runTaskId(ambientRun) : undefined;
            // Capture the ambient run-budget meter ONCE here, on the calling
            // fiber (same reason as ambientTaskId): the `Stream.ensuring`
            // finalizer below may run on a different fiber after a hop, where
            // re-reading `CurrentRunBudget` could silently return null. The
            // captured reference is mutated in place at finalization.
            const ambientMeter = yield* FiberRef.get(CurrentRunBudget);
            yield* emitLLMRequestStartedWith(request, "stream", ambientTaskId, facts);
            const streamTaskId = traced.traceContext?.taskId ?? ambientTaskId ?? PLACEHOLDER_TASK_ID;
            const streamIteration = traced.traceContext?.iteration ?? PLACEHOLDER_ITERATION;
            const thinkingStream = yield* makeThinkingStreamEmitter({
              taskId: streamTaskId,
              iteration: streamIteration,
            });
            const accum = yield* Ref.make<{
              content: string;
              toolCalls: { name: string; id: string; argsJson: string }[];
              usage?: PartialCompletion["usage"];
              resolvedParams?: PartialCompletion["resolvedParams"];
              timings?: ProviderTimings;
              stopReason?: StopReason;
              thinking?: string;
              /** In-band stream `error` event message (the stream itself ends successfully). */
              streamError?: string;
              /** Wall-clock ms of the first output delta (per call, never shared). */
              firstOutputAt?: number;
            }>({ content: "", toolCalls: [] });
            const innerStream = yield* inner.stream(request).pipe(
              Effect.tapError((err) =>
                emitForRequestWith(traced, "", Date.now() - start, "stream", undefined, ambientTaskId, facts, describeLlmFailure(err)),
              ),
            );
            return innerStream.pipe(
              Stream.tap((event: StreamEvent) =>
                Effect.gen(function* () {
                  yield* Ref.update(accum, (prev) => {
                  const s =
                    prev.firstOutputAt === undefined && isOutputDelta(event)
                      ? { ...prev, firstOutputAt: Date.now() }
                      : prev;
                  switch (event.type) {
                    case "text_delta":
                      return { ...s, content: s.content + event.text };
                    case "thinking_delta":
                      // W1.4 forensics: accumulate the internal-reasoning
                      // channel alongside the visible text. Emitted only when
                      // the provider's thinking-capability seam is on —
                      // presence is data, never consent (W1.2 ruling).
                      return { ...s, thinking: (s.thinking ?? "") + event.thinking };
                    case "content_complete": {
                      // Prefer the provider's authoritative accumulated text
                      // when it arrives — text_delta sums may diverge for
                      // providers that emit normalized completes. Also capture
                      // the stop reason it carries (B4): without this, traces
                      // recorded "end_turn" for max_tokens truncations and
                      // masked thinking-token starvation during diagnosis.
                      return {
                        ...s,
                        content: event.content,
                        // Streaming symmetry with CompletionResponse.thinking:
                        // when the provider reports the full accumulated
                        // reasoning here, it is authoritative over the
                        // delta-sum (same contract as think.ts's accumulator).
                        ...(event.thinking !== undefined && event.thinking.length > 0
                          ? { thinking: event.thinking }
                          : {}),
                        ...(event.stopReason !== undefined && s.stopReason === undefined
                          ? { stopReason: event.stopReason }
                          : {}),
                      };
                    }
                    case "tool_use_start":
                      return {
                        ...s,
                        toolCalls: [...s.toolCalls, { name: event.name, id: event.id, argsJson: "" }],
                        stopReason: "tool_use" as StopReason,
                      };
                    case "tool_use_delta": {
                      // Deltas attach to the most recently started call
                      // (provider sequencing contract: tool_use_start always
                      // precedes its tool_use_delta chunks, and providers
                      // don't interleave deltas across concurrent calls).
                      if (s.toolCalls.length === 0) return s;
                      const last = s.toolCalls[s.toolCalls.length - 1]!;
                      return {
                        ...s,
                        toolCalls: [
                          ...s.toolCalls.slice(0, -1),
                          { ...last, argsJson: last.argsJson + event.input },
                        ],
                      };
                    }
                    case "usage":
                      return {
                        ...s,
                        // Capture the exact provider-resolved context window
                        // (transparency) so the chokepoint can drive the
                        // ContextPressure gauge off the real num_ctx.
                        ...(typeof event.resolvedParams?.contextWindow === "number"
                          ? { resolvedParams: { contextWindow: event.resolvedParams.contextWindow } }
                          : {}),
                        // Load / prefill / decode split, when the provider measures it.
                        ...(event.timings !== undefined ? { timings: event.timings } : {}),
                        usage: {
                          inputTokens: event.usage.inputTokens,
                          outputTokens: event.usage.outputTokens,
                          totalTokens: event.usage.totalTokens,
                          estimatedCost: event.usage.estimatedCost,
                          ...(event.usage.priceSource !== undefined ? { priceSource: event.usage.priceSource } : {}),
                          // Lever 1: carry Anthropic prompt-cache stats off the
                          // usage event so emitForRequest can surface them on the
                          // streamed exchange (the complete() path already does).
                          ...(typeof event.usage.cacheCreationInputTokens === "number"
                            ? { cacheCreationInputTokens: event.usage.cacheCreationInputTokens }
                            : {}),
                          ...(typeof event.usage.cacheReadInputTokens === "number"
                            ? { cacheReadInputTokens: event.usage.cacheReadInputTokens }
                            : {}),
                        },
                      };
                    case "error":
                      return { ...s, streamError: event.error };
                    default:
                      return s;
                  }
                  });
                  if (event.type === "thinking_delta") {
                    yield* thinkingStream.push(event.thinking);
                  } else if (
                    event.type === "text_delta" ||
                    event.type === "tool_use_start" ||
                    event.type === "content_complete"
                  ) {
                    yield* thinkingStream.flush();
                  }
                }),
              ),
              Stream.ensuringWith((exit) =>
                Effect.gen(function* () {
                  yield* thinkingStream.flush();
                  const thinkingAlreadyEmitted = yield* thinkingStream.hasEmitted();
                  const s = yield* Ref.get(accum);
                  // A stream that FAILED (not an early-stop interrupt) records
                  // its error class + message on the exchange.
                  const failure =
                    Exit.isFailure(exit) && !Cause.isInterruptedOnly(exit.cause)
                      ? describeLlmFailure(Cause.squash(exit.cause))
                      : s.streamError !== undefined
                        ? describeLlmFailure({ _tag: IN_BAND_STREAM_ERROR_CLASS, message: s.streamError })
                        : undefined;
                  // Run-scoped budget accounting (Issue #231): the stream's
                  // accumulated usage event is the authoritative spend for this
                  // call. Mutate the captured meter directly (a plain object —
                  // no Effect needed; the Arbitrator reads it synchronously).
                  if (ambientMeter) {
                    // Same total rule as complete(); an unreported half stays
                    // absent (unknown), never a 0.
                    const inputTokens = s.usage?.inputTokens;
                    const outputTokens = s.usage?.outputTokens;
                    const failedHard = Exit.isFailure(exit) && !Cause.isInterruptedOnly(exit.cause);
                    applyRunSpend(ambientMeter, {
                      tokens: s.usage?.totalTokens ?? ((inputTokens ?? 0) + (outputTokens ?? 0)),
                      // A hard-failed stream with no usage is no metered spend
                      // (as complete()); otherwise an absent price is unknown.
                      ...(failedHard && s.usage === undefined ? { cost: 0 } : callCost(s.usage?.estimatedCost)),
                      inputTokens,
                      outputTokens,
                      ...(typeof s.usage?.cacheReadInputTokens === "number"
                        ? { cacheReadTokens: s.usage.cacheReadInputTokens }
                        : {}),
                      ...(typeof s.usage?.cacheCreationInputTokens === "number"
                        ? { cacheWriteTokens: s.usage.cacheCreationInputTokens }
                        : {}),
                      // Same rule as complete(): a call that failed hard is not
                      // counted; an early-stop interrupt still billed, so counts.
                      llmCalls: failedHard ? 0 : 1,
                    });
                    // Resource meter source: this call's prompt-cache reads, when reported.
                    noteCacheRead(ambientMeter, s.usage);
                  }
                  // Parse each call's accumulated JSON argument chunks.
                  // Unparseable JSON (or no deltas at all) never throws from
                  // the observability path — falls back to the raw string,
                  // or omits `arguments` entirely when nothing was captured.
                  const toolCalls =
                    s.toolCalls.length > 0
                      ? s.toolCalls.map((tc) => {
                          let args: unknown;
                          try {
                            args = tc.argsJson ? JSON.parse(tc.argsJson) : undefined;
                          } catch {
                            args = tc.argsJson;
                          }
                          return { name: tc.name, ...(args !== undefined ? { arguments: args } : {}) };
                        })
                      : undefined;
                  // emitForRequestWith directly (not emitForRequest) with the
                  // SAME `ambientTaskId` captured at stream-open time above —
                  // this finalizer can run on a different fiber than the one
                  // that opened the START span, so re-reading the FiberRef
                  // here could silently disagree with what START used.
                  yield* emitForRequestWith(
                    traced,
                    s.content,
                    Date.now() - start,
                    "stream",
                    {
                      stopReason: s.stopReason ?? ("end_turn" as StopReason),
                      toolCalls,
                      usage: s.usage,
                      ...(s.resolvedParams ? { resolvedParams: s.resolvedParams } : {}),
                      ...(s.timings ? { timings: s.timings } : {}),
                      // W1.4 forensics: hand the accumulated reasoning to the
                      // exchange emitter, which caps it to a preview. Only
                      // when non-empty — no-thinking streams keep the exact
                      // HEAD payload shape.
                      ...(s.thinking !== undefined && s.thinking.length > 0
                        ? { thinking: s.thinking }
                        : {}),
                      ...(thinkingAlreadyEmitted ? { thinkingAlreadyEmitted: true } : {}),
                      // Time to first output: lets outputTokensPerSecond
                      // exclude queue + prefill. Absent when nothing streamed.
                      ...(s.firstOutputAt !== undefined
                        ? { firstTokenMs: s.firstOutputAt - start }
                        : {}),
                    },
                    ambientTaskId,
                    facts,
                    failure,
                  );
                }),
              ),
            );
          }),
        embed: inner.embed,
        countTokens: inner.countTokens,
        getModelConfig: inner.getModelConfig,
        getStructuredOutputCapabilities: inner.getStructuredOutputCapabilities,
        capabilities: inner.capabilities,
      } as Context.Tag.Service<LLMService>;
    }),
  );
