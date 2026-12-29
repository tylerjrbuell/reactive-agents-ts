/**
 * act/guard-refusal.ts — answer one call the act-phase guard pipeline refused.
 *
 * The single-call and parallel-batch paths of `act.ts` refuse a guarded call
 * the same way: an action + harness-authored observation step pair, the
 * `onAction` / `onObservation` hook pair, and one `guard-fired` event
 * (`outcome: "block"`, `guard` = the refusing guard's name). The event is the
 * same shape the think-phase tool gate emits, so trace readers
 * (`mechanismActivity`: `guard:<guard>:block`) count act-phase guards too.
 * Before this, a `repetitionGuard` block left no event and a default-on guard
 * read as never firing (H3 2026-11-19, F4).
 */
import { Effect } from "effect";
import type { ToolCallSpec } from "@reactive-agents/tools";
import type { ToolCallReplacedReason } from "@reactive-agents/core";
import { transitionState, type KernelHooks, type KernelState } from "../../state/kernel-state.js";
import type { ReasoningStep } from "../../../types/index.js";
import { blockedCallSteps, NOT_EXECUTED_OUTCOME } from "../../utils/observation-helpers.js";
import { emitGuardFired } from "../../utils/diagnostics.js";
import { MCP_SCHEMA_CIRCUIT_BREAKER_GUARD } from "./mcp-schema-circuit-breaker.js";

/** The `guard-fired` name of a refusal from a guard that does not name itself (a custom `Guard`). */
export const UNNAMED_GUARD = "tool_guard";

/** A guard refusal: the model-visible answer and the refusing guard's name. */
export interface GuardRefusal {
  readonly observation: string;
  readonly guard?: string;
  /** A cached replay of an earlier successful result (`duplicateGuard`), not a denial. */
  readonly replay?: true;
  /** Trace data the refusing guard saw (e.g. `repetition_guard`'s counts and threshold); merged into the event's metadata. */
  readonly detail?: Readonly<Record<string, unknown>>;
}

/**
 * Why the harness answered a refused call itself, by refusing guard (the
 * `ToolCallCompleted.replaced` reason). A guard not named here (the
 * available-tool guard: the tool is not on the run's tool surface; a custom
 * `Guard`) leaves `replaced` absent.
 */
const REPLACED_BY_GUARD: Readonly<Record<string, ToolCallReplacedReason>> = {
  // Refuses an identical repeat of a write that already succeeded.
  side_effect_guard: "duplicate-refusal",
  repetition_guard: "repetition-guard",
  [MCP_SCHEMA_CIRCUIT_BREAKER_GUARD]: "repetition-guard",
  write_before_read_guard: "write-before-read",
  // Refuses a tool the run's input lists as blocked (`blockedTools`).
  blocked_guard: "tool-policy",
};

/** The replaced-call reason for `refusal`; a cached replay is `duplicate-replay` whichever guard served it. */
export function replacedReasonOf(refusal: GuardRefusal): ToolCallReplacedReason | undefined {
  if (refusal.replay === true) return "duplicate-replay";
  return refusal.guard === undefined ? undefined : REPLACED_BY_GUARD[refusal.guard];
}

/** A missing tool is a hard failure; every other refusal answers the call successfully. */
function isGuardHardFailure(observation: string): boolean {
  return observation.includes("is not available in this run");
}

/**
 * Record a refused call and emit its `guard-fired` event.
 *
 * @param state Act-entry state (hook state, task id, iteration).
 * @param steps The round's steps so far; the observation hook sees them plus the action step.
 * @returns The action + observation steps to append to the round.
 */
export function refuseGuardedCall(
  state: KernelState,
  steps: readonly ReasoningStep[],
  call: ToolCallSpec,
  refusal: GuardRefusal,
  hooks: KernelHooks,
): Effect.Effect<readonly [ReasoningStep, ReasoningStep], never> {
  return Effect.gen(function* () {
    const pair = blockedCallSteps(call, refusal.observation, !isGuardHardFailure(refusal.observation), { guard: true, toolUsed: true });
    yield* hooks.onAction(state, call.name, JSON.stringify(call.arguments), { callId: call.id, rationale: call.rationale });
    // A harness reply to a call that never ran is not an ok:true receipt,
    // except a cached replay: it returns the earlier successful result, and a
    // failed receipt showed exact re-fetches as denied calls (owner trace 01M7T08Q64H1).
    const replay = refusal.replay === true;
    const replaced = replacedReasonOf(refusal);
    yield* hooks.onObservation(
      transitionState(state, { steps: [...steps, pair[0]] }),
      refusal.observation,
      replay,
      replaced === undefined ? NOT_EXECUTED_OUTCOME : { ...NOT_EXECUTED_OUTCOME, replaced },
    );
    yield* emitGuardFired({
      taskId: state.taskId,
      iteration: state.iteration,
      guard: refusal.guard ?? UNNAMED_GUARD,
      outcome: replay ? "redirect" : "block",
      reason: refusal.observation,
      metadata: { ...refusal.detail, toolName: call.name, toolCallId: call.id },
    });
    return pair;
  });
}
