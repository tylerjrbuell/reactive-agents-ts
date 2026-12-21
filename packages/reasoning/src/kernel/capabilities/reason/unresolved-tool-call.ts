/**
 * Think phase — unresolved-tool-call strike guard (F2,
 * wiki/Research/Harness-Reports/2026-10-29-text-tool-call-root-cause.md).
 *
 * The tool-call resolver returns `{ _tag: "thinking", reason: "unresolved-tool-call" }`
 * when a reply was tool-call-shaped but could not be resolved (hint already in
 * the content). Re-offering the same tools keeps small models emitting JSON
 * text (measured: 7/11 recover with tools offered, 11/11 with tools withheld).
 *
 *   strike 1  — standard thinking handler (hint reprompt); step is tagged.
 *   strike 2  — plain-text instruction; the NEXT think call withholds tools.
 *   strike 3  — the withheld-tools call STILL came back tool-call-shaped:
 *               terminate honestly via terminate.ts, never the raw JSON.
 *
 * The strike count is DERIVED from `state.steps` (consecutive tagged thought
 * steps; any action or untagged thought resets it) — no kernel-state field, so
 * a counter reset on a real tool call / answer needs no extra write path.
 *
 * Strategy switches reinitialize `steps`, so the derived count alone restarted
 * at zero (R6, Plan 8 K3). The leaving strategy's count rides the `handoff`
 * ledger entry (`protocolStrikes`) and is honored here until a tool call
 * SUCCEEDS after the switch — see {@link unresolvedStrikesOf}.
 */
import { Effect } from "effect";
import { detectToolCallShape } from "@reactive-agents/tools";
import { sentinelDeliverable } from "@reactive-agents/core";
import { emitHarnessSignalInjected } from "../../utils/diagnostics.js";
import { terminate } from "../../loop/terminate.js";
import { transitionState, type KernelState } from "../../state/kernel-state.js";
import { contributeGuidance, textSignal, type PendingGuidance } from "../../state/guidance-channel.js";
import { entriesOfKind, executedToolResults, type RunLedger } from "../../ledger/run-ledger.js";
import { makeStep } from "../sense/step-utils.js";
import { GUARD_OBSERVATION_TAG } from "../../state/kernel-constants.js";
import { looksLikeHarnessInternalText } from "../verify/harness-internal-text.js";
import { deliverableTextOf, hasNoDeliverableText } from "./assistant-turn.js";
import { unavailableToolHint, type UnavailableTool } from "./unavailable-tool-hint.js";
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
 * sees them (shared detector — no regex copy).
 */
export const isToolCallShaped = (text: string, tools: readonly { readonly name: string }[]): boolean =>
  detectToolCallShape(text, tools.map((t) => t.name)).shaped;

/** Strikes after which the next think call is made with tools withheld. */
export const TOOLS_WITHHELD_AFTER = 2;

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
/**
 * Strike-2 instruction: the next call withholds tools, so the model must answer
 * in prose. None of its attempted calls ran; it is told so, and told not to
 * claim their actions (01M6FMFJGN717FFX7RSZH40WDV answered "I have completed the
 * task by saving this price to a file" after two unexecuted calls).
 */
const PLAIN_TEXT_INSTRUCTION =
  "Your last replies were tool-call text that could not be executed. Do NOT call a tool or write JSON. " +
  "None of those tool calls ran, so do not claim their actions were done. " +
  "Answer the task now in plain prose, and say plainly what you could not do.";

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

/**
 * Protocol strikes carried across a strategy switch: the latest `handoff`
 * entry's `protocolStrikes`, honored only while no tool call has SUCCEEDED
 * since that handoff (a success is real progress and clears the debt, exactly
 * as it clears the steps-derived total).
 */
export function carriedProtocolStrikes(ledger: RunLedger | undefined): number {
  const handoffs = entriesOfKind(ledger, "handoff");
  const last = handoffs[handoffs.length - 1];
  if (last === undefined || last.protocolStrikes === undefined) return 0;
  const progressed = executedToolResults(ledger).some((e) => e.seq > last.seq && e.success);
  return progressed ? 0 : last.protocolStrikes;
}

/**
 * THE strike count for a run state: the steps-derived count or the count
 * carried across a strategy switch, whichever is larger (no double counting
 * when the switch also carried the trailing shaped steps).
 */
export function unresolvedStrikesOf(state: KernelState): number {
  return Math.max(unresolvedStrikes(state.steps), carriedProtocolStrikes(state.ledger));
}

/**
 * True when a model thought that is not a shaped-reply artifact follows the
 * latest shaped reply: the withheld call has been answered.
 */
function withheldCallAnswered(steps: readonly ReasoningStep[]): boolean {
  const shaped = unresolvedThoughtSet(steps);
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (s.metadata?.frameworkInstrumentation === UNRESOLVED_TOOL_CALL_TAG) return false;
    if (s.type === "thought" && !shaped.has(s)) return true;
  }
  return false;
}

/**
 * True when the next think call must ship with NO tools. Tools are withheld for
 * ONE call (N7, 2026-11-06 N1-N3 verdict): once that call is answered (a model
 * thought after the latest shaped reply), tools are offered again. The strike
 * count itself is unchanged, so a further shaped reply still escalates.
 */
export function shouldWithholdTools(state: KernelState): boolean {
  return unresolvedStrikesOf(state) >= TOOLS_WITHHELD_AFTER && !withheldCallAnswered(state.steps);
}

/**
 * The guidance a tools-withheld think call renders (N1, 2026-11-06 Workstream H
 * verdict: 16/18 withheld turns told the model to "call X" with zero schemas).
 * Render-time filter, so no writer ordering can break it. It is an allowlist:
 * only facts about the last turn (`toolUnavailable`, built with no callable
 * names at strike 2) and the between-turn environment notice survive. Every
 * other kind can steer toward a tool call and is dropped. `errorRecovery` is
 * always the plain-text instruction: the stall nudge writes the same kind after
 * the strike-2 guard and used to replace it.
 */
export function guidanceForToolsWithheld(g: PendingGuidance): PendingGuidance {
  return {
    ...(g.toolUnavailable ? { toolUnavailable: g.toolUnavailable } : {}),
    errorRecovery: PLAIN_TEXT_INSTRUCTION,
    ...(g.environmentUpdate ? { environmentUpdate: g.environmentUpdate } : {}),
    ...(g.pendingSignals ? { pendingSignals: g.pendingSignals } : {}),
  };
}

const emit = (
  state: KernelState,
  kind: "shape-reprompt" | "tools-withheld" | "withheld-call-refused" | "withheld-deliverable-salvaged" | "terminated",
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

/** Trace event for the tools-withheld think call (emitted by think.ts). */
export const emitToolsWithheld = (state: KernelState) =>
  emit(state, "tools-withheld", unresolvedStrikesOf(state), "think call made with tools withheld");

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
 * continues); strike 2 returns the plain-text-instruction state; strike 3
 * returns the honestly terminated state.
 */
export function guardUnresolvedToolCall(
  state: KernelState,
  turn: UnresolvedTurn,
  content: string,
  /** Off-surface names this turn called (`unavailable-tool-hint.ts`); named in the strike-2 instruction. */
  unavailable: readonly UnavailableTool[] = [],
) {
  return Effect.gen(function* () {
    const strike = unresolvedStrikesOf(state) + 1;
    yield* emit(state, "shape-reprompt", strike, `shaped reply, strike ${strike}`);
    if (strike < TOOLS_WITHHELD_AFTER) return null;
    const stepped = transitionState(state, {
      steps: [...turn.newSteps, makeStep("thought", content, UNRESOLVED_STEP_META)],
      tokens: turn.newTokens,
      inputTokens: turn.newInputTokens,
      outputTokens: turn.newOutputTokens,
      cost: turn.newCost,
      iteration: state.iteration + 1,
    });
    if (strike === TOOLS_WITHHELD_AFTER) {
      // Tools are withheld next turn, so the hint names no callable tools.
      const hint = unavailableToolHint(unavailable, undefined);
      return transitionState(stepped, { pendingGuidance: contributeGuidance(stepped.pendingGuidance, [...textSignal("toolUnavailable", hint), { kind: "errorRecovery", text: PLAIN_TEXT_INSTRUCTION }]) });
    }
    return yield* endUnresolved(state, stepped, strike, "tool-call-shaped reply persisted with tools withheld");
  });
}

/** The honest protocol terminal (strike 3, or a second refusal on a withheld turn). */
function endUnresolved(state: KernelState, stepped: KernelState, strike: number, why: string) {
  return Effect.gen(function* () {
    yield* emit(state, "terminated", strike, why);
    return terminate(stepped, {
      reason: "tool_call_unresolved",
      deliverable: UNRESOLVED_DELIVERABLE,
    });
  });
}

/** The observation a refused call on a tools-withheld turn records. */
export const WITHHELD_CALL_REFUSAL = "Tools are not available on this turn; write the answer.";

/** Guidance for the call after a refusal: none of the calls ran, so none may be claimed. */
const AFTER_REFUSAL_INSTRUCTION =
  "Your last reply called a tool on a turn where tools were not available, so it did not run. " +
  "Write the answer now from the tool results you already have, and do not claim that call's action was done.";

/**
 * True when a think call made with tools WITHHELD (an answer turn, or the strike-2
 * withhold) came back with a tool call anyway: native, or text the resolver
 * extracted. Such a call must never run (ablation 2026-11-10: mimo did this on 2
 * of 7 answer turns; the kernel executed the call and both runs failed).
 */
export const withheldTurnCalledTool = (
  toolsWithheld: boolean,
  meta: { readonly callIds: readonly string[] },
  nativeCalls: readonly unknown[],
): boolean => toolsWithheld && (meta.callIds.length > 0 || nativeCalls.length > 0);

/** The reply's thought with no deliverable view: it is never a draft, a fallback or an answer. */
function withoutDeliverable(steps: readonly ReasoningStep[]): readonly ReasoningStep[] {
  const last = steps[steps.length - 1];
  const turn = last?.metadata?.assistantTurn;
  if (last === undefined || last.type !== "thought" || turn === undefined) return steps;
  return [...steps.slice(0, -1), { ...last, metadata: { ...last.metadata, assistantTurn: { ...turn, deliverableText: "" } } }];
}

/**
 * Refuse a tool call made on a tools-withheld turn: nothing runs, the reply
 * counts as no answer (its thought has no deliverable view, so it is never a
 * draft or a fallback answer), and a guard observation records
 * {@link WITHHELD_CALL_REFUSAL}. On the exit gate's answer turn the refusal is
 * not a protocol strike: the run's own cause (a tool failure, a stall) stays
 * its cause. On the strike-2 withhold it is the protocol failure the strike law
 * counts: the reply is tagged, tools stay withheld for one more call, and a
 * second refusal there terminates honestly (`tool_call_unresolved`), like a
 * third shaped reply.
 */
export function refuseWithheldToolCall(
  state: KernelState,
  turn: UnresolvedTurn,
  content: string,
  struck: boolean,
  /** Names of the refused calls as sent (empty when only text-extracted ids are known). */
  refusedCalls: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const strike = unresolvedStrikesOf(state) + (struck ? 1 : 0);
    yield* emit(state, "withheld-call-refused", strike, "tool call on a tools-withheld turn refused (not executed)");
    const stepped = transitionState(state, {
      steps: [
        ...withoutDeliverable(turn.newSteps),
        ...(struck ? [makeStep("thought", content, UNRESOLVED_STEP_META)] : []),
        makeStep("observation", WITHHELD_CALL_REFUSAL, { frameworkInstrumentation: GUARD_OBSERVATION_TAG, refusedCalls: [...refusedCalls] }),
      ],
      tokens: turn.newTokens,
      inputTokens: turn.newInputTokens,
      outputTokens: turn.newOutputTokens,
      cost: turn.newCost,
      iteration: state.iteration + 1,
    });
    if (struck && strike > TOOLS_WITHHELD_AFTER + 1) {
      return yield* endUnresolved(state, stepped, strike, "tool call persisted with tools withheld");
    }
    return transitionState(stepped, {
      pendingGuidance: contributeGuidance(stepped.pendingGuidance, [{ kind: "errorRecovery", text: AFTER_REFUSAL_INSTRUCTION }]),
    });
  });
}

/**
 * Tools whose arguments may carry a finished plain-text deliverable when
 * emitted on a tools-withheld answer turn (never lookup/search/read tools).
 */
export const WITHHELD_DELIVERABLE_TOOLS: ReadonlySet<string> = new Set([
  "file-write",
  "write-file",
  "final-answer",
  "respond",
  "write_result_to_file",
]);

/** Argument keys checked for a substantive deliverable string, in priority order. */
export const WITHHELD_DELIVERABLE_ARG_KEYS = ["content", "output", "answer", "text", "body"] as const;

/** Minimum non-whitespace chars required to salvage a withheld deliverable. */
export const MIN_WITHHELD_DELIVERABLE_CHARS = 200;

/** Deliverable salvaged from a tool call emitted on a tools-withheld answer turn. */
export interface SalvagedWithheldDeliverable {
  readonly toolName: string;
  readonly argKey: string;
  readonly text: string;
}

/**
 * Extract the longest substantive deliverable string from a deliverable-bearing
 * tool call emitted on a tools-withheld answer turn. Never executes the tool;
 * non-deliverable tools (e.g. `web-search`, `recall`) always return `undefined`.
 */
export function extractWithheldDeliverable(
  calls: readonly { readonly name: string; readonly arguments?: unknown; readonly input?: string }[],
  minChars = MIN_WITHHELD_DELIVERABLE_CHARS,
): SalvagedWithheldDeliverable | undefined {
  let best: SalvagedWithheldDeliverable | undefined;
  for (const call of calls) {
    if (!WITHHELD_DELIVERABLE_TOOLS.has(call.name.toLowerCase())) continue;
    let args: Record<string, unknown> | undefined;
    if (call.arguments !== null && typeof call.arguments === "object" && !Array.isArray(call.arguments)) {
      args = call.arguments as Record<string, unknown>;
    } else if (typeof call.input === "string" && call.input.trim().length > 0) {
      try {
        const parsed: unknown = JSON.parse(call.input);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        continue;
      }
    }
    if (args === undefined) continue;
    for (const key of WITHHELD_DELIVERABLE_ARG_KEYS) {
      const value = args[key];
      if (typeof value !== "string" || value.trim().length < minChars) continue;
      if (best === undefined || value.length > best.text.length) {
        best = { toolName: call.name, argKey: key, text: value };
      }
    }
  }
  return best;
}

/**
 * Promote a substantive deliverable carried in a withheld-turn tool call into
 * the candidate answer text without executing the tool. Emits a trace signal
 * so replays record that no side effect ran; the caller routes the result
 * through the existing termination-oracle / exit-gate path.
 */
export function salvageWithheldDeliverable<
  T extends UnresolvedTurn & {
    readonly thought: string;
    readonly thoughtResponse: {
      readonly content: string;
      readonly stopReason: "end_turn" | "tool_use" | "max_tokens" | "stop_sequence" | "content_filter";
      readonly usage: {
        readonly inputTokens?: number;
        readonly outputTokens?: number;
        readonly totalTokens: number;
        readonly estimatedCost?: number;
      };
      readonly model: string;
      readonly thinking?: string;
    };
    readonly assistantTurn: import("./assistant-turn.js").AssistantTurn;
  },
>(
  state: KernelState,
  turn: T,
  salvaged: SalvagedWithheldDeliverable,
) {
  return Effect.gen(function* () {
    yield* emit(
      state,
      "withheld-deliverable-salvaged",
      0,
      `salvaged ${salvaged.text.length}-char deliverable from withheld ${salvaged.toolName}(${salvaged.argKey}) without executing tool`,
    );
    const salvagedMeta = {
      ...turn.assistantTurn.meta,
      callIds: [] as const,
      consumedSpans: [] as const,
      deliverableText: salvaged.text,
    };
    const last = turn.newSteps[turn.newSteps.length - 1];
    const updatedSteps: readonly ReasoningStep[] =
      last !== undefined && last.type === "thought"
        ? [
            ...turn.newSteps.slice(0, -1),
            {
              ...last,
              content: salvaged.text,
              metadata: {
                ...last.metadata,
                assistantTurn: salvagedMeta,
              },
            },
          ]
        : [
            ...turn.newSteps,
            makeStep("thought", salvaged.text, {
              assistantTurn: salvagedMeta,
            }),
          ];
    return {
      state,
      newSteps: updatedSteps,
      thought: salvaged.text,
      thoughtResponse: { ...turn.thoughtResponse, content: salvaged.text, stopReason: "end_turn" as const },
      assistantTurn: { ...turn.assistantTurn, meta: salvagedMeta },
    };
  });
}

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
 * model spent on a tool call, refused by {@link refuseWithheldToolCall}. Only
 * the answer turn's own reply counts (its first thought, followed by the
 * refusal); `latest` = the most recent gate record is a slipped answer turn.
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
 * True when the latest answer turn was the run's FIRST slip: the exit gate
 * re-asks it once (coverage map 2026-12-01, Cortex 01M8QV2GWRTQ8D5SPDABCDEAE5:
 * the write had landed, the answer turn got a tool call, and the next stall
 * ended the run with no answer). A second slip falls back to the gate's
 * existing decision.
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
  opts: {
    readonly walkBackPastEmpty?: boolean;
    /** Strikes were carried across a strategy switch (no shaped steps may remain in `steps`). */
    readonly carriedUnresolved?: boolean;
  } = {},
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
  return !sawProse && (hasUnresolvedThoughts(steps) || opts.carriedUnresolved === true)
    ? { kind: "unresolved" }
    : undefined;
}
