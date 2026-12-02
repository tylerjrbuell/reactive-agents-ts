/**
 * Think phase — final-turn thinking (harness switch `finalTurnThinking`,
 * `"adaptive"` | `"off"`, default `"off"`).
 *
 * Efficiency census 2026-12-02 (wiki/Research/Harness-Reports/2026-12-02-
 * efficiency-waste-census.md, lever L8): on thinking tiers the answer-only
 * final iteration is the biggest single cost (qwen3:14b: 19% of model wall,
 * 747 of 990 output tokens thinking). Once the tool work is done, that
 * iteration only states what was done.
 *
 * `leanFinalTurn` acted on the same iteration but also withheld the tools, and
 * that part caused its harm (rejected at -24.4pp on gemma4:e4b). This
 * mechanism changes ONE thing on that call: thinking is requested off. The
 * tool surface, the guidance and the output budget are unchanged, so a model
 * that still needs a tool can call it.
 *
 * Activation (all deterministic, adaptive: no model id):
 *  - the switch is `"adaptive"` and `"final_turn_thinking"` is not in
 *    `disabledGuards`;
 *  - the model runs a thinking mode (`profile.thinkingModel`, a capability
 *    signal) and the provider is Ollama: the thinking switch is a latency
 *    lever there, paid tiers keep their reasoning (lean-thinking.ts scoping;
 *    widen by ablation, not by default);
 *  - native function calling, not plan posture, tools not withheld by another
 *    mechanism (the answer turn and the lean final turn already shape that call);
 *  - the iteration is answer-only by the lean final turn's rule
 *    (lean-final-turn.ts {@link answerOnlyFacts}: declared tool work settled,
 *    every named input read);
 *  - not already taken since the last tool call (`finalTurnThinkingAtActions`):
 *    if the reply is not the final answer, the next call thinks again.
 *
 * Record: one `guard-fired` event per activation (`guard: "final_turn_thinking"`,
 * outcome `redirect`, activity key `guard:final_turn_thinking:redirect`,
 * `metadata.thinking: false`, `metadata.toolsKept`). Nothing the exit gate or
 * the arbitrator reads: this changes only how one call is requested.
 */
import { Effect } from "effect";
import { emitGuardFired } from "../../utils/diagnostics.js";
import { transitionState, type KernelContext, type KernelState } from "../../state/kernel-state.js";
import { guardDisabled, type ResolvedHarness } from "../../../harness-config.js";
import { isPlanPosture } from "../../policy/run-posture.js";
import { answerOnlyFacts, isAnswerOnly, type AnswerOnlyFacts } from "./lean-final-turn.js";

// Interface merging keeps kernel-state.ts (LOC-pinned) untouched.
declare module "../../state/kernel-state.js" {
  interface KernelMeta {
    /** Final-turn thinking: the run's action-step count when thinking was last turned off. */
    readonly finalTurnThinkingAtActions?: number;
  }
}

/** Guard name on every final-turn-thinking record (also its `disabledGuards` id). */
export const FINAL_TURN_THINKING_GUARD = "final_turn_thinking";

/** The deterministic facts {@link shouldTurnFinalThinkingOff} decides from. */
export interface FinalTurnThinkingFacts extends AnswerOnlyFacts {
  readonly enabled: boolean;
  readonly thinkingModel: boolean;
  readonly providerName: string | undefined;
  readonly nativeFC: boolean;
  readonly planPosture: boolean;
  readonly toolsWithheld: boolean;
  readonly takenAtActions: number | undefined;
}

/** True when this call's request should carry `thinking: false`. Pure. */
export function shouldTurnFinalThinkingOff(t: FinalTurnThinkingFacts): boolean {
  return (
    t.enabled &&
    t.thinkingModel &&
    t.providerName === "ollama" &&
    t.nativeFC &&
    !t.planPosture &&
    !t.toolsWithheld &&
    isAnswerOnly(t) &&
    t.takenAtActions !== t.actions
  );
}

/** True when the harness has the mechanism on: `"adaptive"` and not disabled by id. */
export function finalTurnThinkingOn(h: Pick<ResolvedHarness, "finalTurnThinking" | "disabledGuards">): boolean {
  return h.finalTurnThinking === "adaptive" && !guardDisabled(h, FINAL_TURN_THINKING_GUARD);
}

/** What {@link decideFinalTurnThinking} returns: the state (stamped when taken) and the decision. */
export interface FinalTurnThinkingDecision {
  readonly state: KernelState;
  /** `true` = this call is requested with thinking off. */
  readonly off: boolean;
}

/**
 * Decide, before the call, whether this call runs with thinking off. When
 * taken: stamps `meta.finalTurnThinkingAtActions` and emits the activation
 * record. Cheap gates first: the contract check runs only when the switch is
 * on for a thinking model on native FC.
 */
export function decideFinalTurnThinking(args: {
  readonly state: KernelState;
  readonly context: KernelContext;
  readonly h: Pick<ResolvedHarness, "finalTurnThinking" | "disabledGuards">;
  readonly toolsWithheld: boolean;
  readonly toolsOnWire: number;
}): Effect.Effect<FinalTurnThinkingDecision, never> {
  return Effect.gen(function* () {
    const { state, context } = args;
    const input = context.input;
    if (!finalTurnThinkingOn(args.h) || context.profile.thinkingModel !== true || context.toolCallingDriver.mode !== "native-fc") {
      return { state, off: false };
    }
    const facts = answerOnlyFacts(state, input);
    const off = shouldTurnFinalThinkingOff({
      enabled: true,
      thinkingModel: true,
      providerName: input.providerName,
      nativeFC: true,
      planPosture: isPlanPosture(input),
      toolsWithheld: args.toolsWithheld,
      ...facts,
      takenAtActions: state.meta.finalTurnThinkingAtActions,
    });
    if (!off) return { state, off: false };
    yield* emitGuardFired({
      taskId: state.taskId,
      iteration: state.iteration,
      guard: FINAL_TURN_THINKING_GUARD,
      outcome: "redirect",
      reason: "answer-only-iteration",
      metadata: { thinking: false, toolsKept: args.toolsOnWire, actions: facts.actions },
    });
    return {
      state: transitionState(state, { meta: { ...state.meta, finalTurnThinkingAtActions: facts.actions } }),
      off: true,
    };
  });
}
