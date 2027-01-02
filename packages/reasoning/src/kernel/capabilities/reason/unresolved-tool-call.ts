/**
 * Think phase — unresolved-tool-call strike guard (F2,
 * wiki/Research/Harness-Reports/2026-10-29-text-tool-call-root-cause.md).
 *
 * The tool-call resolver returns `{ _tag: "thinking", reason: "unresolved-tool-call" }`
 * when a reply was tool-call-shaped but could not be resolved (hint already in
 * the content). Tool schemas stay intact on the wire (zero `tools-withheld`
 * schema stripping — preserves KV cache prefix and `toolSurfaceHash`):
 *
 *   strike 1  — standard thinking handler (hint reprompt); step is tagged.
 *   strike 2  — terminate honestly via terminate.ts (`tool_call_unresolved`),
 *               status="failed", never shipping raw JSON or wiping schemas.
 *
 * The strike count is DERIVED from `state.steps` (consecutive tagged thought
 * steps; any action or untagged thought resets it) — no kernel-state field, so
 * a counter reset on a real tool call / answer needs no extra write path.
 */
import { Effect } from "effect";
import { detectToolCallShape } from "@reactive-agents/tools";
import { sentinelDeliverable } from "@reactive-agents/core";
import { emitHarnessSignalInjected } from "../../utils/diagnostics.js";
import { terminate } from "../../loop/terminate.js";
import { transitionState, type KernelState } from "../../state/kernel-state.js";
import { makeStep } from "../sense/step-utils.js";
import { GUARD_OBSERVATION_TAG } from "../../state/kernel-constants.js";
import { looksLikeHarnessInternalText } from "../verify/harness-internal-text.js";
import { deliverableTextOf, hasNoDeliverableText } from "./assistant-turn.js";
import type { UnavailableTool } from "./unavailable-tool-hint.js";
import {
  UNRESOLVED_TOOL_CALL_TAG,
  countUnresolvedSinceSuccess,
  hasUnresolvedThoughts,
  unresolvedThoughtSet,
  trailingUnresolvedRun,
} from "../reflect/unresolved-steps.js";
import type { ReasoningStep } from "../../../types/index.js";

export { UNRESOLVED_TOOL_CALL_TAG };

/**
 * True when `text` looks like a (failed or healable) tool call. Used to keep
 * shaped replies off the trivial-exit fast path so the resolver/strike guard
 * sees them (shared detector — no regex copy). A mangled slash-tool call is the
 * assistant-turn boundary's verdict (`disposition: "unresolved"`), never
 * re-judged here, so the two cannot disagree.
 */
export const isToolCallShaped = (text: string, tools: readonly { readonly name: string }[]): boolean =>
  detectToolCallShape(text, tools.map((t) => t.name)).shaped;

/** Strikes at which the guard terminates honestly (`tool_call_unresolved`). */
export const UNRESOLVED_STRIKE_LIMIT = 2;

/** Step metadata marking a thought as a shaped-but-unresolved tool-call reply. */
export const UNRESOLVED_STEP_META: ReasoningStep["metadata"] = {
  frameworkInstrumentation: UNRESOLVED_TOOL_CALL_TAG,
};

/** Cause detail of the honest terminal deliverable (also named on a cap failure's error). */
export const UNRESOLVED_CAUSE =
  "the model could not produce a valid tool call (its replies were tool-call text that could not be executed)";
/**
 * Sentinel for a `tool_call_unresolved` terminal (guard + loop-resolution).
 * `terminate()` never ships it as output: the run fails with it as the cause.
 */
export const UNRESOLVED_DELIVERABLE = sentinelDeliverable("no_substantive_output", UNRESOLVED_CAUSE);

/** Consecutive tagged shaped-reply thoughts at the tail of `steps`. */
export function countConsecutiveUnresolved(steps: readonly ReasoningStep[]): number {
  return trailingUnresolvedRun(steps).filter(
    (s) => s.metadata?.frameworkInstrumentation === UNRESOLVED_TOOL_CALL_TAG,
  ).length;
}

/**
 * Strike count: consecutive shaped replies OR the per-run total since the last
 * successful tool call, whichever is larger (native failures between shaped
 * replies must not defeat the guard).
 */
export function unresolvedStrikes(steps: readonly ReasoningStep[]): number {
  return Math.max(countConsecutiveUnresolved(steps), countUnresolvedSinceSuccess(steps));
}

/** THE strike count for a run state: the steps-derived count. */
export function unresolvedStrikesOf(state: KernelState): number {
  return unresolvedStrikes(state.steps);
}

const emit = (
  state: KernelState,
  kind: "shape-reprompt" | "terminated",
  strike: number,
  content: string,
) =>
  emitHarnessSignalInjected({
    taskId: state.taskId,
    iteration: state.iteration,
    signalKind: kind === "terminated" ? "block" : "redirect",
    origin: "unresolved-tool-call-guard",
    content,
    metadata: { kind, strike },
  });

/** The per-turn accounting fields the dispatcher carries into a transition. */
export interface UnresolvedTurn {
  readonly newSteps: readonly ReasoningStep[]
  readonly newTokens: number
  readonly newInputTokens: number | undefined
  readonly newOutputTokens: number | undefined
  readonly newCost: number
}

/**
 * Account one shaped reply. Strike 1 returns `null` (standard thinking handler
 * continues with hint reprompt); strike 2 returns the honestly terminated state
 * (`terminatedBy: "tool_call_unresolved"`, `status: "failed"`) without ever
 * stripping tool schemas from the wire.
 */
export function guardUnresolvedToolCall(
  state: KernelState,
  turn: UnresolvedTurn,
  content: string,
  _unavailable: readonly UnavailableTool[] = [],
) {
  return Effect.gen(function* () {
    const strike = unresolvedStrikesOf(state) + 1;
    yield* emit(state, "shape-reprompt", strike, `shaped reply, strike ${strike}`);
    if (strike < UNRESOLVED_STRIKE_LIMIT) return null;
    const stepped = transitionState(state, {
      steps: [...turn.newSteps, makeStep("thought", content, UNRESOLVED_STEP_META)],
      tokens: turn.newTokens,
      inputTokens: turn.newInputTokens,
      outputTokens: turn.newOutputTokens,
      cost: turn.newCost,
      iteration: state.iteration + 1,
    });
    return yield* endUnresolved(state, stepped, strike, "unresolved tool-call-shaped reply persisted on strike 2");
  });
}

/** The honest protocol terminal (strike 2). */
function endUnresolved(state: KernelState, stepped: KernelState, strike: number, why: string) {
  return Effect.gen(function* () {
    yield* emit(state, "terminated", strike, why);
    return terminate(stepped, {
      reason: "tool_call_unresolved",
      deliverable: UNRESOLVED_DELIVERABLE,
    });
  });
}

/** Legacy refusal marker retained for historical step-log/answer-turn slip detection. */
export const WITHHELD_CALL_REFUSAL = "Tools are not available on this turn; write the answer.";

/** Pure predicate retained for unit tests of withheld-turn tool-call detection. */
export const withheldTurnCalledTool = (
  toolsWithheld: boolean,
  meta: { readonly callIds: readonly string[] },
  nativeCalls: readonly unknown[],
): boolean => toolsWithheld && (meta.callIds.length > 0 || nativeCalls.length > 0);

/**
 * The instruction a re-asked answer turn renders (its `errorRecovery`): the
 * previous answer turn was spent on a refused tool call.
 */
export const ANSWER_TURN_REASK_INSTRUCTION =
  "Your last reply called a tool, but tools are not available on this turn, so that call did not run. " +
  "Reply in plain text only: no tool call and no JSON. " +
  "Write the answer from the tool results you already have, and do not claim that call's action was done.";

const isRefusalStep = (s: ReasoningStep | undefined): boolean =>
  s?.type === "observation" && s.content === WITHHELD_CALL_REFUSAL && s.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG;

/**
 * Answer-turn slips: exit-gate answer turns (records with `answerTurnAt`) the
 * model spent on a refused tool call.
 */
export function answerTurnSlips(steps: readonly ReasoningStep[]): {
  readonly count: number;
  readonly latest: boolean;
  /** Step indexes of the slips' refusal observations. */
  readonly refusals: readonly number[];
} {
  const refusals: number[] = [];
  let latest = false;
  let open = false;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    const record = s.metadata?.exitGate;
    if (record !== undefined) {
      open = record.answerTurnAt !== undefined;
      latest = false;
    } else if (open && s.type === "thought") {
      open = false;
      if (isRefusalStep(steps[i + 1])) {
        refusals.push(i + 1);
        latest = true;
      }
    } else if (s.type === "action") open = false;
  }
  return { count: refusals.length, latest, refusals };
}

/**
 * True when the latest answer turn was the run's FIRST slip.
 */
export function answerTurnReaskDue(steps: readonly ReasoningStep[]): boolean {
  const slips = answerTurnSlips(steps);
  return slips.latest && slips.count === 1;
}

/** Consecutive empty-content "Continue working" nudges at the tail (moved verbatim from the dispatcher). */
export function countEmptyNudges(newSteps: readonly ReasoningStep[]): number {
  return newSteps.reduceRight((count, s) => {
    if (count === -1) return -1;
    if (s.type === "observation" && s.content.startsWith("Continue working")) return count + 1;
    if (s.type === "thought" || s.type === "action") return -1;
    return count;
  }, 0);
}

/** Outcome of the shared last-thought fallback chooser. */
export type FallbackThought =
  | { readonly kind: "prose"; readonly content: string }
  | { readonly kind: "unresolved" };

/**
 * THE last-thought fallback chooser (boundary fix, 2026-10-29). Every site that
 * would ship "the last thought" as output goes through here: shaped-reply
 * artifacts (tagged thoughts + twins, incl. the resolver hint text) are never
 * delivered. `unresolved` = only shaped artifacts exist -> caller terminates
 * honestly (`tool_call_unresolved` + UNRESOLVED_DELIVERABLE). `undefined` = no
 * usable thought at all.
 */
export function chooseFallbackThought(
  steps: readonly ReasoningStep[],
  opts: { readonly walkBackPastEmpty?: boolean } = {},
): FallbackThought | undefined {
  const shaped = unresolvedThoughtSet(steps);
  let sawProse = false;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (s.type !== "thought" || shaped.has(s) || hasNoDeliverableText(s) || looksLikeHarnessInternalText(s.content)) continue;
    sawProse = true;
    const text = deliverableTextOf(s); // the deliverable view: consumed call spans removed
    if (text.trim().length > 0) return { kind: "prose", content: text };
    if (!opts.walkBackPastEmpty) break;
  }
  return !sawProse && hasUnresolvedThoughts(steps) ? { kind: "unresolved" } : undefined;
}
