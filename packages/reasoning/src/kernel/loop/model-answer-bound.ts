// File: src/kernel/loop/model-answer-bound.ts
//
// The bound on the exit gate's denials of the model's own answer.
//
// The gate denies a model answer (`deny`) every time it is proposed while work
// is outstanding; only the iteration cap ended that. When the model repeats its
// answer with no tool call in between, it is not acting on the outstanding
// list, and each further denial buys nothing (mechanism audit 2026-12-02,
// wiki/Research/Harness-Reports/2026-12-02-mechanism-audit.md cleanup item 1:
// gemma4:e4b rw-7 vetoed 2, 5 and 2 times for 12-37k tokens, qwen3:14b re-
// answered after 5 of 6 denials). After MODEL_ANSWER_DENIALS_BEFORE_RELEASE
// such denials the gate stops refusing: the model's answer ships as a partial
// with the `Unfinished:` list (exit-gate.ts `handoff`), never as success while
// a blocking item is open. The release is recorded as an
// `exit_gate_model_bound` guard event (activity key
// `guard:exit_gate_model_bound:terminate`).
//
// Scope: a finished answer held over open work. When an outstanding item is
// about the answer itself (no answer, narration, a next-step announcement:
// exit-gate-answer.ts `answerGap`), the bound does not apply: those denials
// ask for the answer, and their own paths end the run.
//
// Two denials, not one: the first denial is often answered with a tool call
// (gemma4:e4b: call 5, answer 1, end 3 after a denial), so a model gets one
// re-ask after ignoring it; the audit's proposal ("accept at the second
// repeat") is this rule.

import { Effect } from "effect";
import type { ReasoningStep } from "../../types/index.js";
import { emitGuardFired } from "../utils/diagnostics.js";

/** Model-answer denials, with no tool call between them, after which the gate stops refusing. */
export const MODEL_ANSWER_DENIALS_BEFORE_RELEASE = 2;

/** Trace `guard` name of the event recording a release by the bound. */
export const MODEL_ANSWER_BOUND_GUARD = "exit_gate_model_bound";

/** The model's own answer tool: calling it is an answer, not a tool call. */
const ANSWER_TOOL = "final-answer";

const isToolCall = (s: ReasoningStep): boolean =>
  s.type === "action" && (s.metadata?.toolCall?.name ?? s.metadata?.toolUsed) !== ANSWER_TOOL;

/**
 * The gate's denials of a model answer since the run's last tool call (a
 * `final-answer` call is the answer itself and does not count as one). Pure.
 */
export function modelDenialsSinceLastToolCall(steps: readonly ReasoningStep[]): number {
  let denials = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (isToolCall(s)) break;
    const gate = s.metadata?.exitGate;
    if (gate?.proposedBy === "model" && gate.gateDecision === "deny") denials++;
  }
  return denials;
}

/** True when the gate has denied the model's answer enough times with no tool call in between. */
export const modelDenialsSpent = (steps: readonly ReasoningStep[]): boolean =>
  modelDenialsSinceLastToolCall(steps) >= MODEL_ANSWER_DENIALS_BEFORE_RELEASE;

/** Record that the bound released the gate on a model answer with work still outstanding. */
export function emitModelAnswerBoundRelease(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly denials: number;
  readonly outstanding: readonly string[];
}): Effect.Effect<void> {
  return emitGuardFired({
    taskId: args.taskId,
    iteration: args.iteration,
    guard: MODEL_ANSWER_BOUND_GUARD,
    outcome: "terminate",
    reason: `model answer repeated after ${args.denials} denials with no tool call between: the gate stops refusing`,
    metadata: { cause: "model-answer-repeated", denials: args.denials, outstanding: args.outstanding },
  });
}
