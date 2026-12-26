/**
 * Think phase — thinking-runaway recovery (H3 baseline 2026-11-05, defect 3).
 * A `max_tokens` stop with no visible content and no tool call, only thinking,
 * is a runaway, not a truncated answer: escalating the budget (Stage 1) buys a
 * longer runaway. It gets one retry at the SAME budget with a recovery turn,
 * then an honest failure; each decision is a `thinking-runaway` trace signal.
 *
 * The same shape at a natural stop (`end_turn`, cause `thinking-only`: no
 * visible content, no tool call, nothing labelled to rescue from the
 * thinking) has no answer either. Thinking is evidence, never the deliverable
 * (run 01M8WDC8TYVHB07XSREC5WT7ZP shipped gemma4 thinking as the answer), so
 * it takes the same bounded recovery: one retry with thinking off, then an
 * honest failure.
 */
import { Effect } from "effect";
import { modelSynthesisDeliverable } from "@reactive-agents/core";
import { extractThinking } from "../../utils/stream-parser.js";
import { emitHarnessSignalInjected } from "../../utils/diagnostics.js";
import { transitionState, type KernelState, type KernelMessage } from "../../../kernel/state/kernel-state.js";
import { commitDeliverable } from "../../loop/runner-helpers/deliverable.js";
import { salvagedEvidenceSummary } from "../../loop/exit-gate-answer.js";

/** Retries a runaway gets before the run fails (shares maxOutputTokensRecoveryCount). */
export const THINKING_RUNAWAY_RETRIES = 1;

/** The recovery turn appended before the single retry. */
export const THINKING_RUNAWAY_MESSAGE =
  "[Harness] Your reasoning used the whole output budget and produced no answer. Reply now with your next tool call or your final answer. Keep reasoning short.";

/** The recovery turn for a thinking-only reply at a natural stop (no budget was hit). */
export const THINKING_ONLY_MESSAGE =
  "[Harness] Your reply held only reasoning and no answer. Reply now with your next tool call or your final answer. Keep reasoning short.";

/** Why a turn produced only thinking: the output budget ran out, or the model stopped without answering. */
export type ThinkingRunawayCause = "max-tokens" | "thinking-only";

const RECOVERY_MESSAGE: Readonly<Record<ThinkingRunawayCause, string>> = {
  "max-tokens": THINKING_RUNAWAY_MESSAGE,
  "thinking-only": THINKING_ONLY_MESSAGE,
};

/** True when a turn produced only thinking: no content, no tool call. */
export function isThinkingRunaway(content: string, providerThinking: string, toolCallCount: number): boolean {
  if (toolCallCount > 0) return false;
  const { thinking, content: visible } = extractThinking(content);
  return visible.trim().length === 0 && (thinking ?? providerThinking).trim().length > 0;
}

/**
 * True when this think call is the one runaway retry: the last conversation
 * message is the recovery turn {@link recoverThinkingRunaway} appended. The
 * retry request then sends `thinking: false` (CompletionRequest override) —
 * the same budget with thinking still on tends to run away again (Plan 9 #9).
 * A steering message drained between the recovery turn and the retry is user
 * input, not a reply: it is skipped, so the retry still runs with thinking off.
 */
export function isThinkingRunawayRetry(state: KernelState): boolean {
  let i = state.messages.length - 1;
  for (;;) {
    const m = state.messages[i];
    if (m === undefined || m.role !== "user" || m.steeringId === undefined) break;
    i--;
  }
  const last = state.messages[i];
  return (
    last !== undefined &&
    last.role === "user" &&
    (last.content === THINKING_RUNAWAY_MESSAGE || last.content === THINKING_ONLY_MESSAGE)
  );
}

/** Retry once at the existing budget with thinking off, then fail honestly. Never escalates the budget. */
export function recoverThinkingRunaway(
  state: KernelState,
  thinkingChars: number,
  outputTokens: number | undefined,
  cause: ThinkingRunawayCause = "max-tokens",
) {
  return Effect.gen(function* () {
    const attempt = (state.maxOutputTokensRecoveryCount ?? 0) + 1;
    const exhausted = attempt > THINKING_RUNAWAY_RETRIES;
    const label = cause === "max-tokens" ? "thinking runaway" : "thinking-only reply";
    yield* emitHarnessSignalInjected({
      taskId: state.taskId,
      iteration: state.iteration,
      signalKind: exhausted ? "block" : "redirect",
      origin: "thinking-runaway",
      content: exhausted
        ? `${label} repeated after a retry: run failed`
        : `${label}: retry at the same output budget with a recovery turn and thinking off`,
      metadata: { cause, thinkingChars, ...(outputTokens !== undefined ? { outputTokens } : {}), attempt, exhausted, ...(exhausted ? {} : { retryThinking: false }) },
    });
    if (exhausted) {
      const failed = transitionState(state, {
        status: "failed",
        error:
          cause === "max-tokens"
            ? "thinking runaway: the model spent its output budget reasoning and produced no answer"
            : "thinking-only reply: the model returned reasoning with no answer and no tool call, again after a retry with thinking off",
      });
      const salvaged = salvagedEvidenceSummary(state);
      return salvaged !== undefined
        ? commitDeliverable(
            failed,
            modelSynthesisDeliverable({ type: "thought", content: salvaged, iteration: state.iteration }),
            { terminatedBy: "thinking_runaway" },
          )
        : failed;
    }
    const recovery: KernelMessage = { role: "user", content: RECOVERY_MESSAGE[cause] };
    return transitionState(state, {
      messages: [...state.messages, recovery],
      maxOutputTokensRecoveryCount: attempt,
    });
  });
}
