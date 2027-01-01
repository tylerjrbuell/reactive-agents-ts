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
import { emitGuardFired, emitHarnessSignalInjected } from "../../utils/diagnostics.js";
import { transitionState, type KernelState, type KernelMessage } from "../../../kernel/state/kernel-state.js";
import { commitDeliverable } from "../../loop/runner-helpers/deliverable.js";
import { salvagedEvidenceSummary } from "../../loop/exit-gate.js";
import { contributeGuidance } from "../../state/guidance-channel.js";
import { cutOffToolCallGuidance } from "./cut-off-tool-call.js";

/** Retries a runaway gets before the run fails (shares maxOutputTokensRecoveryCount). */
export const THINKING_RUNAWAY_RETRIES = 1;

/** Max post-runaway truncation recoveries (at most 1 bounded recovery turn total). */
export const POST_RUNAWAY_MAX_RECOVERIES = 1;

/** Floor in tokens for a bounded thinking-runaway retry output budget. */
export const THINKING_RUNAWAY_RETRY_BUDGET_FLOOR = 2048;

/** The recovery turn appended before the single retry. */
export const THINKING_RUNAWAY_MESSAGE =
  "[Harness] Your reasoning used the whole output budget and produced no answer. Reply now with your next tool call or your final answer. Keep reasoning short.";

/** The recovery turn for a thinking-only reply at a natural stop (no budget was hit). */
export const THINKING_ONLY_MESSAGE =
  "[Harness] Your reply held only reasoning and no answer. Reply now with your next tool call or your final answer. Keep reasoning short.";

/** The bounded follow-up turn when a thinking-runaway retry still truncates at max_tokens. */
export const POST_RUNAWAY_TRUNCATION_MESSAGE =
  "[Harness] Your reply hit the output limit again. Stop writing reasoning prose and immediately emit ONE tool call or your concise final answer.";

/** Terse action-first trailing recovery guidance when active tools exist and 0 tool calls have been emitted yet (RC-1). */
export const THINKING_RUNAWAY_TOOL_FIRST_GUIDANCE =
  "Thinking budget exhausted. Do not outline or explain steps in prose — call your first tool directly now.";

/** True when the run has already executed or recorded at least one tool call. */
export function hasEmittedAnyToolCall(state: KernelState): boolean {
  if (state.toolsUsed.size > 0) return true;
  return state.steps.some((s) => s.type === "action");
}

/**
 * Meta/discovery tools that load, inspect, or organize tools/context without
 * performing substantive domain work. A successful call to these alone does
 * not suppress `toolChoice: "required"` on thinking-runaway recovery retry.
 */
export const NON_SUBSTANTIVE_RUNAWAY_TOOLS: ReadonlySet<string> = new Set([
  "load_mcp_server",
  "discover-tools",
  "activate-skill",
  "recall",
  "brief",
  "find",
  "todo",
]);

/** True when the run has at least one successful tool observation (`observationResult.success === true`). */
export function hasSuccessfulToolCall(state: KernelState): boolean {
  return state.steps.some(
    (s) => s.type === "observation" && s.metadata?.observationResult?.success === true,
  );
}

/**
 * True when the run has at least one successful domain/work tool observation
 * (excluding meta/discovery-only tools in {@link NON_SUBSTANTIVE_RUNAWAY_TOOLS}).
 */
export function hasSuccessfulWorkToolCall(state: KernelState): boolean {
  return state.steps.some(
    (s) =>
      s.type === "observation" &&
      s.metadata?.observationResult?.success === true &&
      !NON_SUBSTANTIVE_RUNAWAY_TOOLS.has(s.metadata.observationResult.toolName),
  );
}

/** Optional context for {@link recoverThinkingRunaway}. */
export interface RecoverThinkingRunawayOptions {
  /** True when the run has active tools offered on the surface (`tools.length > 0`). */
  readonly hasActiveTools?: boolean;
}

/**
 * Bounded output budget for a thinking-runaway retry, which runs with
 * `thinking: false` and therefore does not need the +6000 thinking allowance.
 * Uses at least {@link THINKING_RUNAWAY_RETRY_BUDGET_FLOOR} (or the tier's
 * non-thinking base budget when larger), capped by `normalBudget` so a smaller
 * configured budget is never raised.
 */
export function thinkingRunawayRetryBudget(
  normalBudget: number | undefined,
  nonThinkingBaseBudget: number | undefined,
): number | undefined {
  if (normalBudget === undefined) return undefined;
  return Math.min(
    normalBudget,
    Math.max(nonThinkingBaseBudget ?? 1500, THINKING_RUNAWAY_RETRY_BUDGET_FLOOR),
  );
}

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
    (last.content === THINKING_RUNAWAY_MESSAGE ||
      last.content === THINKING_ONLY_MESSAGE ||
      last.content === POST_RUNAWAY_TRUNCATION_MESSAGE)
  );
}

/** Retry once at the existing budget with thinking off, then fail honestly. Never escalates the budget. */
export function recoverThinkingRunaway(
  state: KernelState,
  thinkingChars: number,
  outputTokens: number | undefined,
  cause: ThinkingRunawayCause = "max-tokens",
  options?: RecoverThinkingRunawayOptions,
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
        meta: { ...state.meta, terminatedBy: "thinking_runaway" },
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
    const toolFirst = options?.hasActiveTools === true && !hasEmittedAnyToolCall(state);
    return transitionState(state, {
      messages: [...state.messages, recovery],
      ...(toolFirst
        ? {
            pendingGuidance: contributeGuidance(state.pendingGuidance, [
              { kind: "errorRecovery", text: THINKING_RUNAWAY_TOOL_FIRST_GUIDANCE },
            ]),
          }
        : {}),
      maxOutputTokensRecoveryCount: attempt,
    });
  });
}

/** Arguments for {@link recoverPostRunawayTruncation}. */
export interface PostRunawayTruncationArgs {
  readonly state: KernelState;
  readonly contentChars: number;
  readonly toolNames: readonly string[];
  readonly outputTokens: number | undefined;
  /** True when the run has active tools offered on the surface (`tools.length > 0`). */
  readonly hasActiveTools?: boolean;
}

/**
 * Intercept a `max_tokens` stop on a thinking-runaway retry BEFORE Stage-1 4x
 * escalation: never set `maxOutputTokensOverride`, emit `guard:runaway_recovery:block`,
 * and either take one bounded concise recovery turn or fail honestly once
 * post-runaway retries are exhausted.
 */
export function recoverPostRunawayTruncation(args: PostRunawayTruncationArgs) {
  return Effect.gen(function* () {
    const { state, contentChars, toolNames, outputTokens } = args;
    const toolCallCount = toolNames.length;
    const recoveryCount = state.maxOutputTokensRecoveryCount ?? 0;
    const attempt = recoveryCount + 1;
    const exhausted = toolCallCount > 0 ? attempt > POST_RUNAWAY_MAX_RECOVERIES + 1 : attempt > POST_RUNAWAY_MAX_RECOVERIES;
    yield* emitGuardFired({
      taskId: state.taskId,
      iteration: state.iteration,
      guard: "runaway_recovery",
      outcome: "block",
      reason: "post-runaway-no-escalate",
      metadata: {
        cause: "post-runaway-no-escalate",
        contentChars,
        toolCallCount,
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        recoveryCount,
        exhausted,
      },
    });
    if (exhausted) {
      const failed = transitionState(state, {
        status: "failed",
        error:
          "thinking runaway: post-runaway recovery truncated at output budget without completing a tool call or final answer",
        meta: { ...state.meta, terminatedBy: "thinking_runaway" },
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
    const recovery: KernelMessage = { role: "user", content: POST_RUNAWAY_TRUNCATION_MESSAGE };
    if (toolCallCount > 0) {
      const cutAt = outputTokens ?? 0;
      return transitionState(state, {
        messages: [...state.messages, recovery],
        pendingGuidance: contributeGuidance(state.pendingGuidance, [
          {
            kind: "errorRecovery",
            text: cutOffToolCallGuidance(toolNames, cutAt),
          },
        ]),
        maxOutputTokensRecoveryCount: attempt,
      });
    }
    const toolFirst = args.hasActiveTools === true && !hasEmittedAnyToolCall(state);
    return transitionState(state, {
      messages: [...state.messages, recovery],
      ...(toolFirst
        ? {
            pendingGuidance: contributeGuidance(state.pendingGuidance, [
              { kind: "errorRecovery", text: THINKING_RUNAWAY_TOOL_FIRST_GUIDANCE },
            ]),
          }
        : {}),
      maxOutputTokensRecoveryCount: attempt,
    });
  });
}
