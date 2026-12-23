/**
 * One Ollama `completeStructured()` attempt, read off the non-streaming chat
 * response: content, usage, stop reason and thinking size.
 *
 * Usage comes from the shared `ollamaUsage` (`prompt_eval_count` /
 * `eval_count`), the same shaping the complete() and stream() paths use, so
 * the structured-usage sink (and its per-attempt report) is populated for the
 * local provider too.
 */
import { reportedStopReason } from '../params/stop-reason.js'
import type { PricingRegistry } from '../price-book/schema.js'
import type { StructuredAttemptResult } from '../structured-parse-retry.js'
import { ollamaUsage } from './ollama-call-facts.js'
import { splitLeadingReasoning } from '../thinking/leaked-reasoning.js'

/** The fields of an Ollama chat response a structured attempt reads. */
export type OllamaStructuredResponse = {
    readonly message?: { readonly content?: string; readonly thinking?: string }
    readonly prompt_eval_count?: number
    readonly eval_count?: number
    readonly done_reason?: string
}

/**
 * Shape an Ollama chat response into a structured attempt result.
 * `stopReason` comes from `done_reason` (`stop` -> `end_turn`, `length` ->
 * `max_tokens`, anything else passed through raw). `thinkingChars` is the
 * length of the reasoning the model produced, present only when it thought.
 *
 * `think` is the switch the request sent. When it was `false` and the model
 * reasoned anyway, a leading reasoning block (closed by `</think>`, often with
 * no opening tag) prefixes the JSON; it is moved out of `content` with the
 * same detector complete() and stream() use (../thinking/leaked-reasoning.ts),
 * so the parse sees only the JSON and the block counts as `thinkingChars`.
 */
export function ollamaStructuredAttempt(
    response: OllamaStructuredResponse,
    think?: boolean,
    model?: string,
    registry?: PricingRegistry,
): StructuredAttemptResult {
    const stopReason = reportedStopReason(response.done_reason, 'ollama')
    const raw = response.message?.content ?? ''
    const leaked = think === false ? splitLeadingReasoning(raw) : undefined
    const thinking = response.message?.thinking || leaked?.thinking
    return {
        content: leaked?.answer ?? raw,
        // Same usage shaping as complete() and stream() (./ollama-call-facts.ts).
        usage: ollamaUsage(response, model, registry),
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(typeof thinking === 'string' && thinking.length > 0
            ? { thinkingChars: thinking.length }
            : {}),
    }
}
