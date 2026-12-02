/**
 * What one Ollama chat call reports about itself, and how long the server
 * keeps the model loaded between calls.
 *
 * - {@link ollamaUsage}: token usage from `prompt_eval_count` / `eval_count`.
 * - {@link ollamaTimings}: the load / prefill / decode split of the call's
 *   wall time, from Ollama's nanosecond `*_duration` fields.
 * - {@link resolveOllamaKeepAlive}: the `keep_alive` sent on every request.
 *   It decides whether the NEXT call pays `load_duration` again.
 *
 * One home for these so the complete(), stream() and completeStructured()
 * paths in the pinned `local.ts` shell read the wire identically.
 */
import type { ProviderTimings } from '../provider-transparency.js'
import type { TokenUsage } from '../types.js'
import { LOCAL_COST_FIELDS } from '../price-book/price-usage.js'

/** The fields of a final Ollama chat response (or `done` stream chunk) read here. */
export type OllamaCallFacts = {
    readonly prompt_eval_count?: number
    readonly eval_count?: number
    readonly total_duration?: number
    readonly load_duration?: number
    readonly prompt_eval_duration?: number
    readonly eval_duration?: number
}

/**
 * Token usage of one Ollama call. An absent count stays `undefined`
 * (unknown), never a measured 0; `totalTokens` sums what was reported.
 * Local models are free ($0, price-book).
 */
export function ollamaUsage(response: OllamaCallFacts): TokenUsage {
    const inputTokens = response.prompt_eval_count
    const outputTokens = response.eval_count
    return {
        inputTokens,
        outputTokens,
        totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
        ...LOCAL_COST_FIELDS,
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
    return {
        ...(loadMs !== undefined ? { loadMs } : {}),
        ...(prefillMs !== undefined ? { prefillMs } : {}),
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
