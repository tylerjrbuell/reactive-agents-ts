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
import type { StructuredAttemptResult } from '../structured-parse-retry.js'
import { ollamaUsage } from './ollama-call-facts.js'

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
 * length of `message.thinking`, present only when the model thought.
 */
export function ollamaStructuredAttempt(
    response: OllamaStructuredResponse
): StructuredAttemptResult {
    const stopReason = reportedStopReason(response.done_reason, 'ollama')
    const thinking = response.message?.thinking
    return {
        content: response.message?.content ?? '',
        // Same usage shaping as complete() and stream() (./ollama-call-facts.ts).
        usage: ollamaUsage(response),
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(typeof thinking === 'string' && thinking.length > 0
            ? { thinkingChars: thinking.length }
            : {}),
    }
}
