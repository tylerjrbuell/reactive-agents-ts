/**
 * Think phase — final-turn thinking (harness switch `finalTurnThinking`,
 * `"adaptive"` | `"off"`, default `"adaptive"` since 2026-12-02).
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
 *    if the reply is not the final answer, the next call thinks again;
 *  - no thinking-off request earlier in the run came back with the model
 *    reasoning anyway (`meta.thinkingOffIneffective`, set by
 *    {@link noteThinkingSuppressed} from the provider-observed
 *    `resolvedParams.thinkingSuppressed === false` on the stream's usage
 *    event). On such a model the switch saves nothing yet still changes the
 *    request, so the harness stops asking. Absent or `true` change nothing.
 *
 * Record: one `guard-fired` event per activation (`guard: "final_turn_thinking"`,
 * outcome `redirect`, activity key `guard:final_turn_thinking:redirect`,
 * `metadata.thinking: false`, `metadata.toolsKept`). An answer-only
 * opportunity held back by an ineffective switch is outcome `pass` with
 * `metadata.cause: "not-suppressed"` (activity key
 * `guard:final_turn_thinking:pass@not-suppressed`). Nothing the exit gate or
 * the arbitrator reads: this changes only how one call is requested.
 */
import { Effect } from "effect";
import { emitGuardFired } from "../../utils/diagnostics.js";
import { transitionState, type KernelContext, type KernelState } from "../../state/kernel-state.js";
import { guardDisabled, type ResolvedHarness } from "../../../harness-config.js";
import { isPlanPosture } from "../../policy/run-posture.js";
import { answerOnlyFacts, isAnswerOnly, type AnswerOnlyFacts } from "./answer-only-facts.js";

// Interface merging keeps kernel-state.ts (LOC-pinned) untouched.
declare module "../../state/kernel-state.js" {
  interface KernelMeta {
    /**
     * Final-turn thinking: the run's action-step count when it last decided an
     * answer-only iteration (thinking turned off, or held back by
     * {@link KernelMeta.thinkingOffIneffective}).
     */
    readonly finalTurnThinkingAtActions?: number;
    /**
     * A thinking-off request in this run came back with the model reasoning
     * anyway (provider-observed `resolvedParams.thinkingSuppressed === false`).
     * Sticky for the run.
     */
    readonly thinkingOffIneffective?: boolean;
  }
}

/**
 * Record what the provider observed about a thinking-off request (the stream's
 * usage event, `resolvedParams.thinkingSuppressed`). Only `false` (the model
 * reasoned anyway) marks the run; `true` and absent return `state` unchanged,
 * so a mark is never cleared. Keys only on the observed field, never on a
 * model id. Pure.
 */
export function noteThinkingSuppressed(state: KernelState, thinkingSuppressed: boolean | undefined): KernelState {
  if (thinkingSuppressed !== false || state.meta.thinkingOffIneffective === true) return state;
  return transitionState(state, { meta: { ...state.meta, thinkingOffIneffective: true } });
}

/** Guard name on every final-turn-thinking record (also its `disabledGuards` id). */
export const FINAL_TURN_THINKING_GUARD = "final_turn_thinking";

/** `metadata.cause` on a held-back opportunity: activity key `guard:final_turn_thinking:pass@not-suppressed`. */
const NOT_SUPPRESSED = "not-suppressed";

/** The deterministic facts {@link shouldTurnFinalThinkingOff} decides from. */
export interface FinalTurnThinkingFacts extends AnswerOnlyFacts {
  readonly enabled: boolean;
  readonly thinkingModel: boolean;
  readonly providerName: string | undefined;
  readonly nativeFC: boolean;
  readonly planPosture: boolean;
  readonly toolsWithheld: boolean;
  readonly takenAtActions: number | undefined;
  /** A thinking-off request earlier in the run did not stop the model's reasoning. */
  readonly offIneffective: boolean;
}

/** Every fact except the observed thinking-off outcome holds. Pure. */
function finalTurnEligible(t: FinalTurnThinkingFacts): boolean {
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

/** True when this call's request should carry `thinking: false`. Pure. */
export function shouldTurnFinalThinkingOff(t: FinalTurnThinkingFacts): boolean {
  return finalTurnEligible(t) && !t.offIneffective;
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
    const all: FinalTurnThinkingFacts = {
      enabled: true,
      thinkingModel: true,
      providerName: input.providerName,
      nativeFC: true,
      planPosture: isPlanPosture(input),
      toolsWithheld: args.toolsWithheld,
      ...facts,
      takenAtActions: state.meta.finalTurnThinkingAtActions,
      offIneffective: state.meta.thinkingOffIneffective === true,
    };
    if (!finalTurnEligible(all)) return { state, off: false };
    const stamped = transitionState(state, { meta: { ...state.meta, finalTurnThinkingAtActions: facts.actions } });
    if (all.offIneffective) {
      // Held back: the switch was observed not to work for this model. One
      // record per answer-only opportunity, so the A/B gate sees it.
      yield* emitGuardFired({
        taskId: state.taskId,
        iteration: state.iteration,
        guard: FINAL_TURN_THINKING_GUARD,
        outcome: "pass",
        reason: "thinking-off-not-suppressed",
        metadata: { cause: NOT_SUPPRESSED, actions: facts.actions },
      });
      return { state: stamped, off: false };
    }
    yield* emitGuardFired({
      taskId: state.taskId,
      iteration: state.iteration,
      guard: FINAL_TURN_THINKING_GUARD,
      outcome: "redirect",
      reason: "answer-only-iteration",
      metadata: { thinking: false, toolsKept: args.toolsOnWire, actions: facts.actions },
    });
    return { state: stamped, off: true };
  });
}
