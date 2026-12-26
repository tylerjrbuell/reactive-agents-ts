/**
 * detach-gate.ts — the detach-mode durable gate for one act round.
 *
 * Without a `preJudge` the first gated call pauses the run. With one, each
 * gated call is put to the `answer-for-me` judge first: `approve` runs the call
 * this round with no pause, `deny` refuses it, and `escalate` (also a defect or
 * a `timeoutMs` overrun, fail-closed) pauses for the human card.
 *
 * A pause splits the round in order and loses no call. The calls ahead of the
 * paused one run this round, then the run pauses. The calls behind it are held:
 * not run, not judged, stored in the checkpoint behind the paused call
 * ({@link awaitingApprovalState}) and acted after the decision, under this same
 * gate (loop/runner-resume-reentry.ts). The one exception is a final answer
 * ({@link withoutFinalAnswer}).
 *
 * Settled calls are handed to the dispatch primitive as pre-resolved outcomes,
 * so the judge's audit fact lands on the observation like the block path's. The
 * escalated call has no observation: its fact goes straight on the run ledger.
 */
import { Cause, Effect, Option } from "effect";
import { finalAnswerTool, type ApprovalJudgedFact, type ToolCallSpec } from "@reactive-agents/tools";
import { recordApprovalJudged } from "../../ledger/emit.js";
import { transitionState, type KernelState, type ToolServiceInstance } from "../../state/kernel-state.js";
import {
  decideCallApproval,
  firstDetachGatedCall,
  handlerDeniedMessage,
  preflightGatedCall,
  type BlockApprovalOutcome,
  type PendingApproval,
  type PreJudgeVerdict,
  type ResolvedApprovalPolicy,
} from "./approval-gate.js";

type GateCall = { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> };

/** What the detach gate decided for this round's calls. */
export interface DetachRound<C extends GateCall> {
  /** The calls to run this round (all of them when nothing pauses). */
  readonly runnable: readonly C[];
  /** Judge-settled calls, keyed by call id, for `ToolObserveConfig.preResolvedApprovals`. */
  readonly outcomes?: ReadonlyMap<string, BlockApprovalOutcome>;
  /** The call the human must decide; the run pauses for it once `runnable` has run. */
  readonly pause?: C;
  /** The calls behind `pause`, in order: neither run nor judged until it is decided. */
  readonly held?: readonly C[];
  /** What the judge said about `pause`; absent when no judge was asked. */
  readonly pauseJudgment?: ApprovalJudgedFact;
}

/**
 * `calls` without a final-answer call. In a batch that pauses, the model wrote
 * that answer before the decision: run ahead of the pause it could end the run
 * without the gated call, run after a denial it could claim the denied action.
 * The model answers again once the decision is in the thread.
 */
export const withoutFinalAnswer = <C extends { readonly name: string }>(calls: readonly C[]): readonly C[] =>
  calls.filter((c) => c.name.toLowerCase().replace(/_/g, "-") !== finalAnswerTool.name);

/** Split a round at the call that pauses it: what runs now, what waits. */
const splitAt = <C extends GateCall>(calls: readonly C[], at: number) => ({
  runnable: withoutFinalAnswer(calls.slice(0, at)),
  pause: calls[at]!,
  held: withoutFinalAnswer(calls.slice(at + 1)),
});

/**
 * Ask the judge about one call; a defect or `timeoutMs` overrun escalates to
 * the human. Every escalation carries a judgment, so the pause it causes can
 * always say what the judge did.
 */
const askJudge = (
  policy: ResolvedApprovalPolicy,
  pending: PendingApproval,
): Effect.Effect<PreJudgeVerdict, never> =>
  Effect.suspend(() => {
    const startedAt = Date.now();
    const model = policy.answerForMe?.model;
    const escalate = (rationale: string): PreJudgeVerdict => ({
      verdict: "escalate",
      judgment: {
        toolName: pending.toolName,
        effect: pending.effect ?? "unknown",
        tier: "system1",
        ...(model !== undefined ? { model } : {}),
        decision: "escalate-to-human",
        rationale,
        latencyMs: Date.now() - startedAt,
      },
    });
    const judged = Effect.suspend(() => policy.preJudge!(pending));
    const bounded =
      policy.timeoutMs !== undefined && Number.isFinite(policy.timeoutMs) && policy.timeoutMs > 0
        ? judged.pipe(
            Effect.timeoutTo({
              duration: policy.timeoutMs,
              onSuccess: (v) => v,
              onTimeout: () => escalate(`Approval judge gave no answer within ${policy.timeoutMs}ms — escalating to a person.`),
            }),
          )
        : judged;
    return bounded.pipe(
      Effect.map((v) =>
        v.verdict === "escalate" && v.judgment === undefined
          ? escalate(v.reason ?? "Approval judge escalated to a person and gave no rationale.")
          : v,
      ),
      Effect.catchAllCause((cause) =>
        Cause.isInterruptedOnly(cause)
          ? Effect.failCause(cause)
          : Effect.succeed(escalate(`Approval judge failed (${Cause.pretty(cause).split("\n")[0]}) — escalating to a person.`)),
      ),
    );
  });

/**
 * Decide this round's detach gate. Honors the policy deny (no judge call) and
 * the tool preflight (a refused call never reaches the judge or a human).
 */
export function gateDetachRound<C extends GateCall>(
  calls: readonly C[],
  policy: ResolvedApprovalPolicy,
  iteration: number,
  toolService: Option.Option<ToolServiceInstance>,
): Effect.Effect<DetachRound<C>, never> {
  return Effect.gen(function* () {
    if (policy.preJudge === undefined) {
      const first = yield* firstDetachGatedCall(calls, policy, iteration, toolService);
      return first === undefined ? { runnable: calls } : splitAt(calls, calls.indexOf(first));
    }
    const outcomes = new Map<string, BlockApprovalOutcome>();
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      const verdict = yield* decideCallApproval(c.name, c.arguments, policy, { iteration, toolService });
      if (verdict.action !== "require-approval") continue;
      if ((yield* preflightGatedCall(toolService, c.name, c.arguments, policy, iteration)) !== undefined) continue;
      const answer = yield* askJudge(policy, {
        toolName: c.name,
        args: c.arguments,
        iteration,
        ...(verdict.effect !== undefined ? { effect: verdict.effect } : {}),
        ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
        ...(policy.timeoutMs !== undefined ? { timeoutMs: policy.timeoutMs } : {}),
      });
      const withJudgment = answer.judgment !== undefined ? { judgment: answer.judgment } : {};
      if (answer.verdict === "approve") {
        outcomes.set(c.id, { gated: true, approved: true, ...withJudgment });
      } else if (answer.verdict === "deny") {
        outcomes.set(c.id, { gated: true, approved: false, message: handlerDeniedMessage(c.name, answer.reason), ...withJudgment });
      } else {
        return {
          ...splitAt(calls, i),
          ...(answer.judgment !== undefined ? { pauseJudgment: answer.judgment } : {}),
          ...(outcomes.size > 0 ? { outcomes } : {}),
        };
      }
    }
    return { runnable: calls, ...(outcomes.size > 0 ? { outcomes } : {}) };
  });
}

/**
 * `state` with the paused call's judgment on the run ledger. A paused call has
 * no observation to carry it, unlike a call that ran or was denied. Written on
 * the state the round starts from, so every exit of the round keeps it; the
 * runner's ledger tap publishes it with the iteration's other entries. Stamped
 * with the iteration the round's own step entries get.
 */
export function recordPausedJudgment(state: KernelState, judgment: ApprovalJudgedFact): KernelState {
  return transitionState(state, { ledger: recordApprovalJudged(state.ledger, judgment, state.iteration + 1) });
}

/**
 * `state` with `call` stored as the call awaiting a human decision, and the
 * pending batch cut to that call and the `held` ones behind it (both serialized
 * into the checkpoint). The caller finalizes it with `awaiting-approval`; this
 * module never calls `terminate`.
 */
export function awaitingApprovalState(
  state: KernelState,
  call: ToolCallSpec,
  held: readonly ToolCallSpec[] = [],
): KernelState {
  return transitionState(state, {
    meta: {
      ...state.meta,
      awaitingApprovalFor: { gateId: crypto.randomUUID(), toolName: call.name, args: call.arguments },
      pendingNativeToolCalls: [call, ...held],
    },
  });
}
