/**
 * The ONE terminal synthesis call — the LLM pass that renders a run's
 * deliverable (Plan 9 Phase 2, one completion authority).
 *
 * Six terminal sites used to hand-roll the identical call: the strategy
 * quality gate (`finalize.ts` `enforceQualityGate`), the budget-band forced
 * synthesis (`runner-helpers/pace-terminal.ts`), the §9 output quality gate,
 * the §9.0 grounding (D1) and scaffold-leak (D2) repairs, and the exit-gate
 * handoff synthesis. Each one: `purpose: "synthesize"` on the generous budget
 * (H3: the deliverable render is the one place spend is always justified),
 * temperature 0.2, provider errors swallowed to an empty answer, and the
 * answer read through `extractDeliverableContent` so a `<think>` preamble
 * never leaks into the user-facing output and thinking is never the answer.
 *
 * Callers keep their own prompt and their own empty / revalidation semantics;
 * only the call lives here. `seam-terminal-pipeline.test.ts` pins that no other
 * kernel/strategy source issues a generous synthesis call directly.
 */
import { Duration, Effect } from "effect";
import type { LLMMessage, LLMService } from "@reactive-agents/llm-provider";
import { gatewayComplete } from "../llm-gateway.js";
import { extractDeliverableContent } from "../utils/stream-parser.js";
import { NO_TOKEN_SPEND, usageSpend, type TokenSpend } from "../run-budget.js";

/** Bounded default output token cap for terminal synthesis (prevents 8192-token local runaway). */
export const DEFAULT_TERMINAL_SYNTHESIS_MAX_TOKENS = 2048;

/** Bounded default wall-clock timeout for terminal synthesis (prevents 300s local hangs). */
export const DEFAULT_TERMINAL_SYNTHESIS_TIMEOUT_MS = 60_000;

/** The rendered answer (thinking-safe, NOT trimmed) plus the call's spend (incl. the provider's split). */
export interface TerminalSynthesis extends TokenSpend {
  readonly content: string;
}

/** Inputs of one terminal synthesis call. */
export interface TerminalSynthesisRequest {
  /** The synthesis instruction, sent as the trailing user message. */
  readonly prompt: string;
  /** Optional system prompt (reused from the think pass to preserve the cached KV prefix). */
  readonly systemPrompt?: string;
  /** Optional cache-stable wire conversation prefix; when present, `prompt` is appended as a trailing user turn. */
  readonly conversationMessages?: readonly LLMMessage[];
  /** Optional output-token cap; defaults to {@link DEFAULT_TERMINAL_SYNTHESIS_MAX_TOKENS}. */
  readonly maxTokens?: number;
  /** Optional thinking override; defaults to `false` so local models do not hang inside reasoning blocks. */
  readonly thinking?: boolean;
  /** Optional wall-clock timeout in milliseconds; defaults to {@link DEFAULT_TERMINAL_SYNTHESIS_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** Correlates the exchange to its run in traces. */
  readonly traceContext?: { readonly taskId?: string; readonly iteration?: number };
}

/**
 * Run one terminal synthesis. Never fails: a provider error or timeout yields
 * an empty `content` with zero spend, so every caller falls back to its own floor.
 */
export function runTerminalSynthesis(
  llm: LLMService["Type"],
  request: TerminalSynthesisRequest,
): Effect.Effect<TerminalSynthesis, never, never> {
  const messages: readonly LLMMessage[] =
    request.conversationMessages !== undefined && request.conversationMessages.length > 0
      ? [...request.conversationMessages, { role: "user", content: request.prompt }]
      : [{ role: "user", content: request.prompt }];
  const maxTokens =
    request.maxTokens !== undefined && Number.isFinite(request.maxTokens) && request.maxTokens > 0
      ? Math.floor(request.maxTokens)
      : DEFAULT_TERMINAL_SYNTHESIS_MAX_TOKENS;
  const timeoutMs =
    request.timeoutMs !== undefined && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
      ? Math.floor(request.timeoutMs)
      : DEFAULT_TERMINAL_SYNTHESIS_TIMEOUT_MS;

  return gatewayComplete(
    llm,
    { purpose: "synthesize", budgetClass: "generous", budgetTokens: maxTokens },
    {
      messages,
      ...(request.systemPrompt !== undefined ? { systemPrompt: request.systemPrompt } : {}),
      temperature: 0.2,
      thinking: request.thinking ?? false,
      ...(request.traceContext !== undefined ? { traceContext: request.traceContext } : {}),
    },
  ).pipe(
    Effect.map((response): TerminalSynthesis => ({
      content: extractDeliverableContent(response),
      ...usageSpend(response.usage),
    })),
    Effect.catchAll(() => Effect.succeed<TerminalSynthesis>({ content: "", ...NO_TOKEN_SPEND })),
    Effect.timeoutTo({
      duration: Duration.millis(timeoutMs),
      onTimeout: () => ({ content: "", ...NO_TOKEN_SPEND }),
      onSuccess: (s) => s,
    }),
  );
}
