// File: src/fork/prefix-replay-llm.ts
/**
 * Recorded-prefix / live-suffix LLMService for the fork-replay counterfactual.
 *
 * A fork re-runs a recorded cell from the start with the same seed and the
 * same bench build. Model calls `0..forkAt-1` (`complete` / `stream` only) are
 * answered from the recording, so the prefix costs no decode time and cannot
 * drift on a tier whose seeded decode is not exact. From call `forkAt` on, the
 * live provider answers (seeded through `LLM_DEFAULT_SEED`, as in the bench).
 * `completeStructured`, `embed` and the capability probes always go live: their
 * recorded form is not dispensable, and seeded decode reproduces them.
 *
 * Fidelity is measured, never assumed. Every call's request key (the replay
 * package's `exchangeKey` over system prompt + messages, plus the tool names
 * sent) is compared with the recorded call at the same index. A prefix call
 * whose request differs from the recording means the rebuilt harness state
 * already diverged: the layer stops dispensing and goes live from there, and
 * the log names the call (`prefixDivergedAt`).
 */
import { Effect, Layer, Schema, Stream } from "effect"
import {
  LLMService,
  createLLMProviderLayer,
  messageContentToString,
  type CompletionRequest,
  type CompletionResponse,
  type StopReason,
  type StreamEvent,
  type StructuredCompletionRequest,
  type ToolCall,
} from "@reactive-agents/llm-provider"
import { exchangeKey, type RecordedExchangeResponse } from "@reactive-agents/replay"
import type { TraceEvent } from "@reactive-agents/trace"

/** One recorded `complete` / `stream` call, in run order. */
export interface RecordedCall {
  /** Request key: `exchangeKey(system, messages)` + `|` + tool names sent. */
  readonly key: string
  readonly response: RecordedExchangeResponse & {
    readonly truncated?: boolean
    /** Full thinking length; the trace keeps only a capped preview. */
    readonly thinkingChars?: number
    readonly thinkingPreview?: string
  }
}

/** The recorded thinking text when the trace holds all of it; null when the model emitted none. */
export const fullThinkingOf = (r: RecordedCall["response"]): { readonly text: string | null; readonly complete: boolean } => {
  const n = r.thinkingChars ?? 0
  if (n === 0) return { text: null, complete: true }
  const p = r.thinkingPreview ?? ""
  return p.length >= n ? { text: p, complete: true } : { text: null, complete: false }
}

/** What happened to one live-run model call. */
export interface ForkCallLog {
  readonly index: number
  readonly mode: "replayed" | "live"
  /** The live request equals the recorded request at this index (null: the recording has no call here). */
  readonly matchesRecording: boolean | null
}

/** Mutable per-run log the fork CLI reads after the run. */
export interface ForkLog {
  readonly calls: ForkCallLog[]
  /** First prefix call whose request differed from the recording; null = prefix faithful. */
  prefixDivergedAt: number | null
  /** Prefix responses dispensed from a recording that was truncated (8000-char response cap). */
  truncatedPrefixResponses: number
  /**
   * Prefix responses whose thinking the trace holds only as a capped preview,
   * so the replayed response carries no thinking. A run that reads thinking
   * (empty-content rescue) can diverge after one of these.
   */
  thinkingNotReplayed: number
  /** `completeStructured` calls answered from the recorded prefix / sent live. */
  structuredReplayed: number
  structuredLive: number
}

const STOP_REASONS: readonly StopReason[] = ["end_turn", "max_tokens", "stop_sequence", "tool_use"]
const toStopReason = (s: string | undefined): StopReason =>
  s !== undefined && (STOP_REASONS as readonly string[]).includes(s) ? (s as StopReason) : "end_turn"

const requestKeyOf = (systemPrompt: string | undefined, messages: readonly { role: string; content: string }[], tools: readonly string[]): string =>
  `${exchangeKey(systemPrompt, messages)}|${tools.join(",")}`

/** Request key of a live request (same projection as {@link recordedCalls}). */
export function liveRequestKey(req: CompletionRequest): string {
  return requestKeyOf(
    req.systemPrompt,
    req.messages.map((m) => ({ role: m.role, content: messageContentToString(m.content) })),
    (req.tools ?? []).map((t) => t.name),
  )
}

/** The recorded `complete` / `stream` calls of one trace, in order. */
export function recordedCalls(events: readonly TraceEvent[]): RecordedCall[] {
  const out: RecordedCall[] = []
  for (const e of events) {
    if (e.kind !== "llm-exchange" || e.requestKind === "completeStructured") continue
    out.push({ key: requestKeyOf(e.systemPrompt, e.messages, e.toolSchemaNames), response: e.response })
  }
  return out
}

/**
 * The recorded `completeStructured` calls (planner, classifier) among
 * `events[0..end)`: the structured part of a prefix that ends at event `end`
 * (the activation event, or the fork-point model call).
 */
export function recordedStructuredBefore(events: readonly TraceEvent[], end: number): RecordedCall[] {
  const out: RecordedCall[] = []
  for (const e of events.slice(0, end)) {
    if (e.kind !== "llm-exchange" || e.requestKind !== "completeStructured") continue
    out.push({ key: requestKeyOf(e.systemPrompt, e.messages, e.toolSchemaNames), response: e.response })
  }
  return out
}

/** Event index of the `n`-th (0-based) `complete` / `stream` call; `events.length` when the run made fewer. */
export function callEventIndex(events: readonly TraceEvent[], n: number): number {
  let calls = 0
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if (e.kind === "llm-exchange" && e.requestKind !== "completeStructured" && calls++ === n) return i
  }
  return events.length
}

/**
 * Index of the first recorded `complete` / `stream` call made AFTER the first
 * event that satisfies `isActivation` = the number of calls before it, which is
 * the fork point. Null when no event matches.
 */
export function forkPointOf(events: readonly TraceEvent[], isActivation: (e: TraceEvent) => boolean): number | null {
  let calls = 0
  for (const e of events) {
    if (isActivation(e)) return calls
    if (e.kind === "llm-exchange" && e.requestKind !== "completeStructured") calls++
  }
  return null
}

const usageOf = (r: RecordedExchangeResponse) => ({
  inputTokens: r.tokensIn ?? 0,
  outputTokens: r.tokensOut ?? 0,
  totalTokens: (r.tokensIn ?? 0) + (r.tokensOut ?? 0),
  // A replayed call bills nothing new: the recording already paid for it.
  estimatedCost: 0,
  priceSource: "price-book" as const,
})

// Tool-call ids are unique per run, as a live provider's are (`ollama-tc-<ms>-<i>`). The
// kernel pairs an observation to its action BY CALL ID; ids that repeated across model
// calls (`fork_0` on every call) paired observations to the wrong actions, and the
// duplicate guard's note named the wrong outstanding file (sweep 2026-12-02: every
// cogito:8b h3-todo-heavy divergence sat on a duplicate_guard activation).
const toolCallId = (callIndex: number, i: number): string => `fork-tc-${callIndex}-${i}`

const toolCallsOf = (r: RecordedExchangeResponse, callIndex: number): readonly ToolCall[] | undefined =>
  r.toolCalls && r.toolCalls.length > 0
    ? r.toolCalls.map((tc, i) => ({ id: toolCallId(callIndex, i), name: tc.name, input: tc.arguments }))
    : undefined

// The stop reason rides on `content_complete` (a `max_tokens` truncation changes what the
// kernel does next: the first full-corpus sweep lost it and diverged on cogito:8b
// h3-required-tools run 0 at call 7).
function streamEventsOf(r: RecordedCall["response"], callIndex: number): readonly StreamEvent[] {
  const out: StreamEvent[] = []
  const thinking = fullThinkingOf(r).text
  if (thinking !== null) out.push({ type: "thinking_delta", thinking })
  if (r.content) out.push({ type: "text_delta", text: r.content })
  for (const [i, tc] of (r.toolCalls ?? []).entries()) {
    out.push({ type: "tool_use_start", id: toolCallId(callIndex, i), name: tc.name })
    if (tc.arguments !== undefined) out.push({ type: "tool_use_delta", input: JSON.stringify(tc.arguments) })
  }
  out.push({
    type: "content_complete",
    content: r.content,
    ...(thinking !== null ? { thinking } : {}),
    stopReason: toStopReason(r.stopReason),
  })
  out.push({ type: "usage", usage: usageOf(r) })
  return out
}

/** Options for {@link makePrefixReplayLLMLayer}. */
export interface PrefixReplayOptions {
  readonly recorded: readonly RecordedCall[]
  /** Calls `0..forkAt-1` replay; `forkAt` and later go live. `0` = fully live (an A/A rerun). */
  readonly forkAt: number
  /** Live provider and model (the bench tier). */
  readonly provider: "ollama" | "anthropic" | "openai" | "gemini"
  readonly model: string
  /** `withThinking` the bench cell ran with, when set. */
  readonly thinking?: boolean
  readonly log: ForkLog
  /** Recorded `completeStructured` calls of the prefix ({@link recordedStructuredBefore}); matched by request key. */
  readonly structuredPrefix?: readonly RecordedCall[]
  /** Live layer override (tests); default: the provider layer for `provider` / `model`. */
  readonly live?: Layer.Layer<LLMService>
}

/** Fresh, empty {@link ForkLog}. */
export const emptyForkLog = (): ForkLog => ({
  calls: [],
  prefixDivergedAt: null,
  truncatedPrefixResponses: 0,
  thinkingNotReplayed: 0,
  structuredReplayed: 0,
  structuredLive: 0,
})

/**
 * Build the recorded-prefix / live-suffix layer. Build it inside the seeded
 * scope (the bench's `withRunSeed`): the live provider reads its seed then.
 */
export function makePrefixReplayLLMLayer(o: PrefixReplayOptions): Layer.Layer<LLMService> {
  const live =
    o.live ??
    (createLLMProviderLayer(o.provider, undefined, o.model, o.thinking === undefined ? {} : { thinking: o.thinking }) as Layer.Layer<LLMService>)
  let next = 0
  // Prefix calls are matched BY REQUEST KEY within the first `forkAt` recorded calls,
  // not by position: concurrent calls (plan steps run in parallel) are recorded in
  // completion order, which need not be the order they are sent (sweep 2026-12-02,
  // cogito:8b h3-plan-only). Each recorded call is dispensed at most once.
  const used = new Set<number>()
  const structured = o.structuredPrefix ?? []
  const usedStructured = new Set<number>()
  const findInPrefix = (key: string): number => {
    for (let j = 0; j < Math.min(o.forkAt, o.recorded.length); j++) if (!used.has(j) && o.recorded[j]!.key === key) return j
    return -1
  }
  // Decide one call: replay the recording, or go live (and log either way).
  const route = (req: CompletionRequest): { readonly replay: RecordedCall | null; readonly index: number } => {
    const index = next++
    const key = liveRequestKey(req)
    const rec = o.recorded[index]
    const matches = rec === undefined ? null : rec.key === key
    const inPrefix = index < o.forkAt && o.log.prefixDivergedAt === null
    const j = inPrefix ? findInPrefix(key) : -1
    if (inPrefix && j < 0) o.log.prefixDivergedAt = index
    if (j >= 0) used.add(j)
    const replay = j >= 0 ? o.recorded[j]! : null
    if (replay?.response.truncated) o.log.truncatedPrefixResponses++
    if (replay && !fullThinkingOf(replay.response).complete) o.log.thinkingNotReplayed++
    o.log.calls.push({ index, mode: replay ? "replayed" : "live", matchesRecording: matches })
    return { replay, index }
  }
  return Layer.effect(
    LLMService,
    Effect.gen(function* () {
      const svc = yield* LLMService
      return {
        ...svc,
        complete: (req: CompletionRequest) => {
          const { replay, index } = route(req)
          if (!replay) return svc.complete(req)
          const r = replay.response
          const thinking = fullThinkingOf(r).text
          const response: CompletionResponse = {
            content: r.content,
            ...(thinking !== null ? { thinking } : {}),
            stopReason: toStopReason(r.stopReason),
            usage: usageOf(r),
            model: o.model,
            toolCalls: toolCallsOf(r, index),
          }
          return Effect.succeed(response)
        },
        stream: (req: CompletionRequest) => {
          const { replay, index } = route(req)
          if (!replay) return svc.stream(req)
          return Effect.succeed(Stream.fromIterable(streamEventsOf(replay.response, index)))
        },
        // A structured call of the prefix (planner, classifier) replays its recorded JSON
        // through the request's own schema: seeded decode did not reproduce a qwen3:4b
        // rw-3 plan (sweep 2026-12-02). No match, a cut response or a decode failure: live.
        completeStructured: <A>(req: StructuredCompletionRequest<A>) => {
          const key = liveRequestKey(req)
          const j = o.log.prefixDivergedAt === null ? structured.findIndex((c, k) => !usedStructured.has(k) && c.key === key) : -1
          const goLive = () => {
            o.log.structuredLive++
            return svc.completeStructured(req)
          }
          const rec = j >= 0 ? structured[j]! : undefined
          if (rec === undefined || rec.response.truncated) return goLive()
          return Effect.try(() => JSON.parse(rec.response.content) as unknown).pipe(
            Effect.flatMap((raw) => Schema.decodeUnknown(req.outputSchema)(raw)),
            Effect.tap(() =>
              Effect.sync(() => {
                usedStructured.add(j)
                o.log.structuredReplayed++
              }),
            ),
            Effect.catchAll(goLive),
          )
        },
      }
    }),
  ).pipe(Layer.provide(live))
}
