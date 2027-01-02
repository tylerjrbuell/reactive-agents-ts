/**
 * What one Ollama chat call reports about itself, and how long the server
 * keeps the model loaded between calls.
 *
 * - {@link ollamaUsage}: token usage from `prompt_eval_count` / `eval_count`.
 * - {@link ollamaTimings}: the load / prefill / decode split of the call's
 *   wall time, from Ollama's nanosecond `*_duration` fields.
 * - {@link ollamaLogprobs}: per-token logprobs from the wire shape.
 * - {@link withOllamaResolvedParams}: `num_ctx` used and the observed
 *   thinking-off outcome, as `resolvedParams`.
 * - {@link resolveOllamaKeepAlive}: the `keep_alive` sent on every request.
 *   It decides whether the NEXT call pays `load_duration` again.
 *
 * One home for these so the complete(), stream() and completeStructured()
 * paths in the pinned `local.ts` shell read the wire identically.
 */
import type { ProviderTimings, ResolvedParams } from '../provider-transparency.js'
import type { TokenLogprob, TokenUsage } from '../types.js'
import type { PricingRegistry } from '../price-book/schema.js'
import { LOCAL_COST_FIELDS, costFields, openAICompatBillableUsage } from '../price-book/price-usage.js'

// The loaded-context shortfall check rides on the same per-call `num_ctx` binding (./ollama-ctx-preflight.ts).
export { watchOllamaLoadedCtx } from './ollama-ctx-preflight.js'

/** The fields of a final Ollama chat response (or `done` stream chunk) read here. */
export type OllamaCallFacts = {
    readonly prompt_eval_count?: number | string | null
    readonly eval_count?: number | string | null
    readonly total_duration?: number
    readonly load_duration?: number
    readonly prompt_eval_duration?: number
    readonly eval_duration?: number
    readonly done_reason?: string
}

/** Parse an Ollama token count (number or numeric string) into a finite non-negative integer/number, else undefined. */
const parseTokenCount = (raw: unknown): number | undefined => {
    if (typeof raw === 'number') {
        return Number.isFinite(raw) && raw >= 0 ? raw : undefined
    }
    if (typeof raw === 'string' && raw.trim() !== '') {
        const parsed = Number(raw)
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
    }
    return undefined
}

/**
 * Merge streaming Ollama call facts across chunks so counts or timings
 * reported on an earlier chunk are never clobbered by a later chunk that
 * omits them, while later valid values still win.
 */
export function mergeOllamaCallFacts(
    acc: OllamaCallFacts,
    chunk: OllamaCallFacts,
): OllamaCallFacts {
    const promptEval = parseTokenCount(chunk.prompt_eval_count)
    const evalCount = parseTokenCount(chunk.eval_count)
    const doneReason =
        typeof chunk.done_reason === 'string' && chunk.done_reason.length > 0
            ? chunk.done_reason
            : undefined
    return {
        ...acc,
        ...(promptEval !== undefined ? { prompt_eval_count: promptEval } : {}),
        ...(evalCount !== undefined ? { eval_count: evalCount } : {}),
        ...(nsToMs(chunk.total_duration) !== undefined ? { total_duration: chunk.total_duration } : {}),
        ...(nsToMs(chunk.load_duration) !== undefined ? { load_duration: chunk.load_duration } : {}),
        ...(nsToMs(chunk.prompt_eval_duration) !== undefined ? { prompt_eval_duration: chunk.prompt_eval_duration } : {}),
        ...(nsToMs(chunk.eval_duration) !== undefined ? { eval_duration: chunk.eval_duration } : {}),
        ...(doneReason !== undefined ? { done_reason: doneReason } : {}),
    }
}

/**
 * Token usage of one Ollama call. An absent or non-finite count stays
 * `undefined` (unknown), never a measured 0; `totalTokens` sums what was
 * reported. Explicit user pricing (`registry`) wins when configured for
 * `model`; otherwise local models default to $0 (`price-book`).
 */
export function ollamaUsage(
    response: OllamaCallFacts,
    model?: string,
    registry?: PricingRegistry,
): TokenUsage {
    const inputTokens = parseTokenCount(response.prompt_eval_count)
    const outputTokens = parseTokenCount(response.eval_count)
    const cost =
        model !== undefined && registry !== undefined
            ? costFields(
                  'ollama',
                  model,
                  openAICompatBillableUsage({
                      prompt_tokens: inputTokens,
                      completion_tokens: outputTokens,
                  }),
                  registry,
              )
            : LOCAL_COST_FIELDS
    return {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
        ...cost,
    }
}

/** Nanoseconds to milliseconds; a missing or non-finite value stays unknown. */
const nsToMs = (ns: number | undefined): number | undefined =>
    typeof ns === 'number' && Number.isFinite(ns) && ns >= 0 ? ns / 1_000_000 : undefined

/**
 * The server-measured wall-time split of one Ollama call, in milliseconds:
 * `load_duration` (model load) to `loadMs`, `prompt_eval_duration` (prefill)
 * to `prefillMs`, `eval_duration` (decode, thinking included) to `decodeMs`,
 * `total_duration` to `totalMs`. Returns `undefined` when the response
 * carries none of them (older servers, mocks), so callers attach nothing.
 */
export function ollamaTimings(response: OllamaCallFacts): ProviderTimings | undefined {
    const loadMs = nsToMs(response.load_duration)
    const prefillMs = nsToMs(response.prompt_eval_duration)
    const decodeMs = nsToMs(response.eval_duration)
    const totalMs = nsToMs(response.total_duration)
    if (loadMs === undefined && prefillMs === undefined && decodeMs === undefined && totalMs === undefined) {
        return undefined
    }
    const promptEvalCount = parseTokenCount(response.prompt_eval_count)
    const rawPrefillMsPerToken =
        prefillMs !== undefined && prefillMs > 0 && promptEvalCount !== undefined && promptEvalCount > 0
            ? Math.round((prefillMs / promptEvalCount) * 1000) / 1000
            : undefined
    const prefillMsPerToken =
        rawPrefillMsPerToken !== undefined && Number.isFinite(rawPrefillMsPerToken)
            ? rawPrefillMsPerToken
            : undefined
    return {
        ...(loadMs !== undefined ? { loadMs } : {}),
        ...(prefillMs !== undefined ? { prefillMs } : {}),
        ...(prefillMsPerToken !== undefined ? { prefillMsPerToken } : {}),
        ...(decodeMs !== undefined ? { decodeMs } : {}),
        ...(totalMs !== undefined ? { totalMs } : {}),
    }
}

/**
 * Spreadable form of {@link ollamaTimings}: `{ timings }` when the response
 * reported any duration, `{}` otherwise.
 */
export function withOllamaTimings(response: OllamaCallFacts): { readonly timings?: ProviderTimings } {
    const timings = ollamaTimings(response)
    return timings ? { timings } : {}
}

/** One per-token logprob entry as Ollama puts it on the wire (the SDK types lag the API). */
type OllamaWireLogprob = {
    readonly token: string
    readonly logprob: number
    readonly top_logprobs?: ReadonlyArray<{ readonly token: string; readonly logprob: number }>
}

/**
 * Ollama's wire `logprobs` (a final response or one stream chunk) as
 * `TokenLogprob[]`; `undefined` when the field is absent or not an array.
 * Moved out of `local.ts` (2026-12-02) so complete() and stream() map it once.
 */
export function ollamaLogprobs(raw: unknown): TokenLogprob[] | undefined {
    if (!Array.isArray(raw)) return undefined
    return (raw as readonly OllamaWireLogprob[]).map((lp) => ({
        token: lp.token,
        logprob: lp.logprob,
        ...(lp.top_logprobs
            ? { topLogprobs: lp.top_logprobs.map((t) => ({ token: t.token, logprob: t.logprob })) }
            : {}),
    }))
}

/**
 * Spreadable `{ resolvedParams }` for an Ollama call: the exact context window
 * used (`num_ctx`) and whether a thinking-off request was observed to take
 * effect (`thinkingSuppressed`, see `ResolvedParams`). `{}` when neither is known.
 */
export function withOllamaResolvedParams(
    numCtx: number | undefined,
    thinkingSuppressed: boolean | undefined,
): { readonly resolvedParams?: ResolvedParams } {
    if (numCtx === undefined && thinkingSuppressed === undefined) return {}
    return {
        resolvedParams: {
            ...(numCtx !== undefined ? { contextWindow: numCtx } : {}),
            ...(thinkingSuppressed !== undefined ? { thinkingSuppressed } : {}),
        },
    }
}

/** The `keep_alive` sent when the config sets none (unchanged since before it was configurable). */
export const DEFAULT_OLLAMA_KEEP_ALIVE = '5m'

/**
 * The `keep_alive` for every Ollama chat request: `LLMConfig.ollamaKeepAlive`,
 * else {@link DEFAULT_OLLAMA_KEEP_ALIVE}. A duration string (`"30m"`), seconds
 * as a number, `0` to unload right after the call, or a negative value to
 * keep the model loaded indefinitely (Ollama semantics).
 */
export function resolveOllamaKeepAlive(config: { readonly ollamaKeepAlive?: string | number }): string | number {
    return config.ollamaKeepAlive ?? DEFAULT_OLLAMA_KEEP_ALIVE
}
