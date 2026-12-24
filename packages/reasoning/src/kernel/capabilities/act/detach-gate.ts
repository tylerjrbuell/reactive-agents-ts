/**
 * detach-gate.ts — the detach-mode durable gate for one act round.
 *
 * Without a `preJudge` the first gated call pauses the run before anything
 * runs (the long-standing behavior). With one, each gated call is put to the
 * `answer-for-me` judge first: `approve` runs the call this round with no
 * pause, `deny` refuses it, and `escalate` (also a defect or a `timeoutMs`
 * overrun, fail-closed) pauses for the human card. Calls ahead of the first
 * escalated call run this round; the escalated call and the calls behind it do
 * not (the run pauses at the end of the round, as the old pause dropped them).
 * Settled calls are handed to the dispatch primitive as pre-resolved outcomes,
 * so the judge's audit fact lands on the observation like the block path's.
 */
import { Cause, Effect, Option } from "effect";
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
}

const ESCALATE: PreJudgeVerdict = { verdict: "escalate" };

/** Ask the judge about one call; a defect or `timeoutMs` overrun escalates to the human. */
const askJudge = (
  policy: ResolvedApprovalPolicy,
  pending: PendingApproval,
): Effect.Effect<PreJudgeVerdict, never> => {
  const judged = Effect.suspend(() => policy.preJudge!(pending));
  const bounded =
    policy.timeoutMs !== undefined && Number.isFinite(policy.timeoutMs) && policy.timeoutMs > 0
      ? judged.pipe(Effect.timeoutTo({ duration: policy.timeoutMs, onSuccess: (v) => v, onTimeout: () => ESCALATE }))
      : judged;
  return bounded.pipe(
    Effect.catchAllCause((cause) => (Cause.isInterruptedOnly(cause) ? Effect.failCause(cause) : Effect.succeed(ESCALATE))),
  );
};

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
      return first === undefined ? { runnable: calls } : { runnable: [], pause: first };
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
        return { runnable: calls.slice(0, i), pause: c, ...(outcomes.size > 0 ? { outcomes } : {}) };
      }
    }
    return { runnable: calls, ...(outcomes.size > 0 ? { outcomes } : {}) };
  });
}

/**
 * `state` with `call` stored as the call awaiting a human decision (serialized
 * into the checkpoint). The caller finalizes it with `awaiting-approval`; this
 * module never calls `terminate`.
 */
export function awaitingApprovalState(state: KernelState, call: GateCall): KernelState {
  return transitionState(state, {
    meta: {
      ...state.meta,
      awaitingApprovalFor: { gateId: crypto.randomUUID(), toolName: call.name, args: call.arguments },
    },
  });
}
