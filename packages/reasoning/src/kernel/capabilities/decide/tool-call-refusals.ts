/**
 * Refused tool calls — every call the tool gate keeps out of Act is recorded.
 *
 * `gateNativeToolCallsForRequiredTools` (tool-gating.ts) keeps calls out of a
 * turn for several rules: a used-up `maxCallsPerTool` budget, required-tool
 * steering (only calls toward a missing required tool run), the
 * relevant-tools filter, the one-exploratory-call limit, single-step mode and
 * strict dependency mode. Before this module those calls vanished: no event,
 * nothing in the thread, so the model re-emitted them (H3 at 77b6d6122,
 * `harness:tool-call-dropped` 1→8, trace 01M6PZXKTQ702MXMXRJ1662NDN).
 *
 * For each refused call this module records:
 *   - a `guard-fired` event (`guard: "tool-gate"`, `outcome: "block"`);
 *   - an action step plus a guard observation step (`GUARD_OBSERVATION_TAG`,
 *     so the ledger marks the result `harnessAuthored` and it never counts as
 *     tool evidence), carrying an `intervention` stamped with the iteration;
 *   - a `tool_result` answering the call in the provider thread, so the next
 *     think turn sees "<tool> was not run: <reason>" for that exact call.
 *
 * The thread entry is built from the steps (`refusedCallsOfTurn`) on both
 * paths: Act's conversation assembly adds it next to the calls that ran, and
 * a turn with no call left to run adds it here (`recordRefusedTurn`).
 */
import { Effect } from "effect";
import type { ToolCallSpec } from "@reactive-agents/tools";
import { transitionState, type KernelHooks, type KernelState, type KernelInput, type KernelMessage } from "../../state/kernel-state.js";
import type { ReasoningStep } from "../../../types/index.js";
import { blockedCallSteps, TOOL_POLICY_OUTCOME } from "../../utils/observation-helpers.js";
import { emitGuardFired } from "../../utils/diagnostics.js";
import { META_TOOLS, TOOL_GATE_ACTOR } from "../../state/kernel-constants.js";
import { forbiddenTools } from "../../contract/run-contract.js";
import { callNotReadyReason, recallFromStartActive, type OfferState } from "../reason/tool-surface.js";
import { recallKeyVisibleInWindow } from "../reason/think-guards.js";
import { gateNativeToolCallsForRequiredTools, type GateRefusal, type QuotaBudgetConflict } from "./tool-gating.js";
import { chargeToolCall, runToolCallCounts, type ToolCallCounts } from "./run-tool-call-counts.js";
import { isLoopResumeMarker } from "../reflect/loop-resume-epoch.js";

/** The intervention actor and guard-fired name of a gate refusal. */
export { TOOL_GATE_ACTOR };

/** The model-facing text of one refusal. */
export const refusalText = (r: GateRefusal<ToolCallSpec>): string => `${r.call.name} was not run: ${r.reason}`;

/** The action + guard-observation step pair for each refusal, in call order. */
export function refusalSteps(refused: readonly GateRefusal<ToolCallSpec>[], iteration: number): ReasoningStep[] {
  return refused.flatMap((r) =>
    blockedCallSteps(r.call, refusalText(r), false, {
      guard: true,
      toolUsed: true,
      intervention: {
        actor: TOOL_GATE_ACTOR,
        authorityClass: "deterministic",
        evidence: r.kind,
        whatChanged: `${r.call.name} call not executed`,
        iter: iteration,
      },
    }),
  );
}

/** One `guard-fired` event per refusal. */
export function emitRefusals(
  taskId: string,
  iteration: number,
  refused: readonly GateRefusal<ToolCallSpec>[],
): Effect.Effect<void, never> {
  return Effect.forEach(
    refused,
    (r) =>
      emitGuardFired({
        taskId,
        iteration,
        guard: TOOL_GATE_ACTOR,
        outcome: "block",
        reason: refusalText(r),
        metadata: { toolName: r.call.name, toolCallId: r.call.id, kind: r.kind },
      }),
    { discard: true },
  );
}

/** The gate's verdict for a turn plus the steps recording its refusals. */
export interface GatedTurn {
  readonly effective: readonly ToolCallSpec[];
  readonly blockedOptionalBatch: boolean;
  /** Required-call quotas `maxCallsPerTool` makes impossible (the run fails). */
  readonly quotaBudgetConflict?: readonly QuotaBudgetConflict[];
  readonly refused: readonly GateRefusal<ToolCallSpec>[];
  readonly refusalSteps: readonly ReasoningStep[];
}

/**
 * Count prior consecutive turns (ending at the latest observation) whose calls
 * were refused for empty arguments. Grouped by `intervention.iter` so a
 * multi-call batch in one turn counts as one turn; any other observation resets
 * the streak.
 */
export function priorEmptyArgsTurns(steps: readonly ReasoningStep[]): number {
  const iters = new Set<number>();
  let unindexed = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (isLoopResumeMarker(s)) break; // a resume / model escalation starts a fresh streak
    if (s.type !== "observation") continue;
    const iv = s.metadata?.intervention;
    if (iv?.actor === TOOL_GATE_ACTOR && iv.evidence === "empty-args") {
      if (typeof iv.iter === "number") iters.add(iv.iter);
      else unindexed++;
    } else {
      break;
    }
  }
  return iters.size + unindexed;
}

const MISSING_REQUIRED_PARAM_RE = /missing required (?:parameter|argument|field|property)/i;

function isEmptyArgsObject(args: unknown): boolean {
  return typeof args === "object" && args !== null && !Array.isArray(args) && Object.keys(args).length === 0;
}

function findActionForObservation(
  steps: readonly ReasoningStep[],
  obsIndex: number,
  fallbackToolName?: string,
) {
  const callId = steps[obsIndex]?.metadata?.toolCallId;
  for (let j = obsIndex - 1; j >= 0; j--) {
    const prev = steps[j]!;
    if (isLoopResumeMarker(prev) || prev.type === "thought") break;
    if (prev.type !== "action") continue;
    const tc = prev.metadata?.toolCall;
    if (!tc) continue;
    if (callId !== undefined ? tc.id === callId : fallbackToolName !== undefined && tc.name === fallbackToolName) {
      return tc;
    }
  }
  return undefined;
}

/**
 * True when any observation in the most recent iteration/batch was a
 * missing-required-parameter failure for an empty `{}` tool call (or a
 * tool-gate `empty-args` refusal) whose tool did not subsequently succeed in
 * that same batch. Retires immediately on any subsequent clean iteration.
 */
export function isEmptyArgsRecoveryTurn(steps: readonly ReasoningStep[]): boolean {
  const succeededTools = new Set<string>();
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (isLoopResumeMarker(s) || s.type === "thought") break;
    if (s.type !== "observation") continue;
    const obs = s.metadata?.observationResult;
    if (obs?.success === true) {
      if (obs.toolName) succeededTools.add(obs.toolName);
      continue;
    }
    const iv = s.metadata?.intervention;
    if (iv?.actor === TOOL_GATE_ACTOR && iv.evidence === "empty-args") {
      const toolName = obs?.toolName ?? findActionForObservation(steps, i)?.name;
      if (toolName === undefined || !succeededTools.has(toolName)) return true;
      continue;
    }
    if (obs?.success === false && MISSING_REQUIRED_PARAM_RE.test(s.content)) {
      const tc = findActionForObservation(steps, i, obs.toolName);
      if (tc && isEmptyArgsObject(tc.arguments) && !succeededTools.has(tc.name)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Calls already spent per capped tool: the run's one count, never below what
 * the pass's ledger shows ran (a resumed run restores its ledger into a fresh
 * run scope). Outside a run scope, the ledger alone (the pass is the run).
 */
const spentPerCappedTool = (
  counts: ToolCallCounts | null,
  caps: Readonly<Record<string, number>>,
  ran: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> =>
  Object.fromEntries(Object.keys(caps).map((t) => [t, Math.max(counts?.get(t) ?? 0, ran[t] ?? 0)]));

/**
 * Gate one turn's calls and emit a guard-fired event for every refusal.
 * `maxCallsPerTool` is a run budget: the gate reads the run's one call count
 * (`run-tool-call-counts.ts`, shared with direct dispatch) and charges every
 * admitted call to a capped tool on it.
 */
export function gateTurnToolCalls(
  state: KernelState,
  input: KernelInput,
  allCalls: readonly ToolCallSpec[],
  hooks?: KernelHooks,
): Effect.Effect<GatedTurn, never> {
  return Effect.gen(function* () {
    // Stable tool list: a listed tool whose readiness rule fails is refused
    // here, before the other rules, and never runs.
    const notReady = notReadyRefusals(state, input, allCalls);
    const calls = notReady.length === 0 ? allCalls : allCalls.filter((c) => !notReady.some((r) => r.call === c));
    const caps = input.maxCallsPerTool;
    const counts = caps !== undefined ? yield* runToolCallCounts : null;
    const gated = calls.length === 0 && notReady.length > 0
      ? { effective: [], blockedOptionalBatch: false, refused: [] }
      : gateNativeToolCallsForRequiredTools(
          calls,
          input.requiredTools ?? [],
          state.toolsUsed,
          input.relevantTools,
          state.evidence.successfulCounts,
          input.maxCallsPerTool,
          input.requiredToolQuantities,
          input.strictToolDependencyChain,
          input.nextMovesPlanning,
          caps !== undefined ? spentPerCappedTool(counts, caps, state.evidence.successfulCounts) : undefined,
        );
    // Refusals in call order (refusalSteps' contract).
    const gate = notReady.length === 0
      ? gated
      : { ...gated, refused: [...notReady, ...gated.refused].sort((a, b) => allCalls.indexOf(a.call) - allCalls.indexOf(b.call)) };
    if (counts !== null && caps !== undefined) {
      for (const c of gate.effective) if (caps[c.name] !== undefined) chargeToolCall(counts, c.name);
    }
    const steps = refusalSteps(gate.refused, state.iteration);
    if (hooks !== undefined && gate.refused.length > 0) {
      let runningSteps = state.steps;
      for (let i = 0; i < gate.refused.length; i++) {
        const r = gate.refused[i]!;
        const actionStep = steps[i * 2]!;
        const obsStep = steps[i * 2 + 1]!;
        const callState = runningSteps === state.steps ? state : transitionState(state, { steps: runningSteps });
        yield* hooks.onAction(callState, r.call.name, JSON.stringify(r.call.arguments), {
          callId: r.call.id,
          rationale: r.call.rationale,
        });
        yield* hooks.onObservation(
          transitionState(state, { steps: [...runningSteps, actionStep] }),
          refusalText(r),
          false,
          TOOL_POLICY_OUTCOME,
        );
        runningSteps = [...runningSteps, actionStep, obsStep];
      }
    }
    yield* emitRefusals(state.taskId, state.iteration, gate.refused);
    return {
      ...gate,
      refusalSteps: steps,
    };
  });
}

/**
 * Stable tool list (`harness.stableToolList`): calls to a listed tool whose
 * readiness rule (tool-surface.ts `callNotReadyReason`, the one table) does
 * not hold yet. Empty when the mode is off, so the default gate is unchanged.
 *
 * Recall from start (`harness.recallFromStart`, `recallFromStartActive`)
 * applies the same table to `recall` calls only, with the default surface's
 * own rule ("a non-silent tool has run, or a note was saved"): the call the
 * default surface prevents by hiding `recall` is refused here instead.
 */
export function notReadyRefusals(
  state: KernelState,
  input: KernelInput,
  calls: readonly ToolCallSpec[],
): readonly GateRefusal<ToolCallSpec>[] {
  const stable = input.harness?.stableToolList === true;
  const recallOffered =
    (input.availableToolSchemas ?? []).some((ts) => ts.name === "recall") ||
    (input.allToolSchemas ?? []).some((ts) => ts.name === "recall") ||
    (input.harness !== undefined && recallFromStartActive(input.harness, input.calibration?.observationHandling));
  if ((!stable && !recallOffered) || calls.length === 0) return [];
  const checked = stable ? calls : calls.filter((call) => call.name === "recall");
  if (checked.length === 0) return [];
  const denied = new Set(forbiddenTools(state.meta.runContract));
  // Run catalog ∪ offered set, minus deny-list and META (the resolver's permitted domain).
  const permittedDomain = new Map(
    [...(input.allToolSchemas ?? []), ...(input.availableToolSchemas ?? [])]
      .filter((ts) => !denied.has(ts.name) && !META_TOOLS.has(ts.name))
      .map((ts) => [ts.name, ts] as const),
  );
  const offer: OfferState = {
    permittedDomain: [...permittedDomain.values()],
    flooredNames: new Set(state.meta.stableToolList?.pinned ?? []),
    usedSet: state.toolsUsed,
    iteration: state.iteration,
    notesSaved: state.steps.some(
      (s) => s.type === "action" && s.metadata?.toolCall?.name === "recall" && typeof s.metadata.toolCall.arguments?.content === "string",
    ),
    // Recall from start reads the resolver's fallback rule (no key test), the
    // one that hid `recall` on the default surface.
    ...(stable
      ? { recallKeySurfaced: input.calibration?.observationHandling === "uses-recall" || recallKeyVisibleInWindow(state.messages) }
      : {}),
  };
  return checked.flatMap((call): GateRefusal<ToolCallSpec>[] => {
    const reason = callNotReadyReason(call.name, call.arguments, offer, input.requiredTools ?? []);
    return reason === undefined ? [] : [{ call, kind: "not-ready", reason }];
  });
}

/** A refused call and the text answering it, read back from the steps. */
export interface RefusedCall {
  readonly call: { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> };
  readonly content: string;
}

const answeredCallIds = (messages: readonly KernelMessage[]): ReadonlySet<string> =>
  new Set(messages.flatMap((m) => (m.role === "tool_result" ? [m.toolCallId] : [])));

/**
 * The calls the gate refused at `iteration`, in step order. Calls already
 * answered in `messages` are skipped, so the thread never carries a call twice.
 */
export function refusedCallsOfTurn(
  steps: readonly ReasoningStep[],
  iteration: number,
  messages: readonly KernelMessage[] = [],
): readonly RefusedCall[] {
  const answered = answeredCallIds(messages);
  const actions = new Map(
    steps.flatMap((s) => (s.type === "action" && s.metadata?.toolCall ? [[s.metadata.toolCall.id, s.metadata.toolCall] as const] : [])),
  );
  return steps.flatMap((s) => {
    const i = s.metadata?.intervention;
    const id = s.metadata?.toolCallId;
    if (s.type !== "observation" || i?.actor !== TOOL_GATE_ACTOR || i.iter !== iteration || id === undefined) return [];
    const call = actions.get(id);
    return call && !answered.has(id) ? [{ call, content: s.content }] : [];
  });
}

/**
 * The `tool_result` messages answering refused calls. `refused` marks them so
 * failure counters (reflect/tool-failure-streak.ts) do not read a refusal as a
 * tool failure (H3 at 6a6a7f4d5: five refusals early-stopped a correct run).
 */
export const refusalResults = (refused: readonly RefusedCall[]): KernelMessage[] =>
  refused.map((r) => ({ role: "tool_result", toolCallId: r.call.id, toolName: r.call.name, content: r.content, isError: true, refused: true }));

/**
 * Add a turn's refusals to a state that does not go through Act (every call
 * refused, or a strict-mode redirect): the steps, then an assistant message
 * carrying the refused calls and one `tool_result` per call.
 */
export function recordRefusedTurn(next: KernelState, thought: string, gated: GatedTurn): KernelState {
  if (gated.refused.length === 0) return next;
  const steps = [...next.steps, ...gated.refusalSteps];
  const answered = answeredCallIds(next.messages);
  const refused = gated.refused
    .filter((r) => !answered.has(r.call.id))
    .map((r): RefusedCall => ({ call: { id: r.call.id, name: r.call.name, arguments: r.call.arguments }, content: refusalText(r) }));
  if (refused.length === 0) return transitionState(next, { steps });
  const assistant: KernelMessage = { role: "assistant", content: thought, toolCalls: refused.map((r) => r.call) };
  return transitionState(next, { steps, messages: [...next.messages, assistant, ...refusalResults(refused)] });
}
