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
import type {
  PauseReasonKind,
  PendingApprovalBatch,
  PendingApprovalItem,
  TrustGrant,
  TrustScope,
} from "@reactive-agents/core";
import {
  finalAnswerTool,
  type ApprovalJudgedFact,
  type ApprovalVerdict,
  type ToolCallSpec,
  type ToolEffect,
} from "@reactive-agents/tools";
import {
  recordApprovalJudged,
  recordGrantExpired,
  recordGrantMatched,
} from "../../ledger/emit.js";
import { transitionState, type KernelState, type ToolServiceInstance } from "../../state/kernel-state.js";
import {
  decideCallApproval,
  handlerDeniedMessage,
  preflightToolIfSupported,
  type BlockApprovalOutcome,
  type PendingApproval,
  type PreJudgeVerdict,
  type ResolvedApprovalPolicy,
} from "./approval-gate.js";

type GateCall = { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> };

/** Metadata stored on `KernelState.meta.awaitingApprovalFor` during a durable approval pause. */
export interface AwaitingApprovalMeta {
  readonly gateId: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly effect?: ToolEffect;
  readonly reason?: string;
  readonly pauseReasonKind?: PauseReasonKind;
  readonly expiredGrant?: TrustGrant;
  readonly batch?: PendingApprovalBatch;
}

/** One grant-matched ledger fact captured while evaluating a detach round. */
export interface DetachGrantMatchFact {
  readonly grantId: string;
  readonly scope: TrustScope;
  readonly target: string;
  readonly toolName: string;
  readonly toolCallId?: string;
}

/** One grant-expired ledger fact captured while evaluating a detach round. */
export interface DetachGrantExpiredFact {
  readonly grantId: string;
  readonly scope: TrustScope;
  readonly target: string;
  readonly toolName: string;
  readonly expiredReason: "ttl" | "max-calls" | "max-cost" | "revoked";
  readonly callsUsed?: number;
  readonly maxCalls?: number;
}

/** Optional identity context threaded into {@link gateDetachRound}. */
export interface DetachGateContext {
  readonly agentId?: string;
  readonly sessionId?: string;
}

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
  /** Full approval verdict for `pause`, when known. */
  readonly pauseVerdict?: ApprovalVerdict;
  /** Coalesced batch of gated calls awaiting approval in this turn. */
  readonly pauseBatch?: PendingApprovalBatch;
  /** Active TrustGrant matches for runnable calls in this round. */
  readonly grantMatches?: readonly DetachGrantMatchFact[];
  /** Expired or exhausted TrustGrants encountered on paused calls in this round. */
  readonly grantExpirations?: readonly DetachGrantExpiredFact[];
}

const isFinalAnswerCall = (c: { readonly name: string }): boolean =>
  c.name.toLowerCase().replace(/_/g, "-") === finalAnswerTool.name;

/**
 * `calls` without a final-answer call. In a batch that pauses, the model wrote
 * that answer before the decision: run ahead of the pause it could end the run
 * without the gated call, run after a denial it could claim the denied action.
 * The model answers again once the decision is in the thread.
 */
export const withoutFinalAnswer = <C extends { readonly name: string }>(calls: readonly C[]): readonly C[] =>
  calls.filter((c) => !isFinalAnswerCall(c));

function deriveExpiredReason(
  grant: TrustGrant,
  now: number,
): "ttl" | "max-calls" | "max-cost" | "revoked" {
  if (grant.revokedAt !== undefined) return "revoked";
  if (grant.maxCalls !== undefined && grant.callsUsed >= grant.maxCalls) return "max-calls";
  if (grant.maxCost !== undefined && grant.costUsed >= grant.maxCost) return "max-cost";
  if (grant.expiresAt !== undefined && grant.expiresAt <= now) return "ttl";
  return "ttl";
}

function makePendingApprovalItem<C extends GateCall>(
  call: C,
  verdict: ApprovalVerdict,
  gateId: string,
): PendingApprovalItem {
  return {
    gateId,
    toolCallId: call.id,
    toolName: call.name,
    args: call.arguments,
    ...(verdict.effect !== undefined ? { effect: verdict.effect } : {}),
    ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
    ...(verdict.pauseReasonKind !== undefined ? { pauseReasonKind: verdict.pauseReasonKind } : {}),
    ...(verdict.expiredGrant !== undefined
      ? {
          expiredGrantId: verdict.expiredGrant.id,
          callsUsed: verdict.expiredGrant.callsUsed,
          ...(verdict.expiredGrant.maxCalls !== undefined
            ? { maxCalls: verdict.expiredGrant.maxCalls }
            : {}),
        }
      : {}),
  };
}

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
 * Coalesces all gated calls in a turn (without `preJudge`) into a single
 * {@link PendingApprovalBatch} while keeping `pause` and `held` backwards-compatible.
 */
export function gateDetachRound<C extends GateCall>(
  calls: readonly C[],
  policy: ResolvedApprovalPolicy,
  iteration: number,
  toolService: Option.Option<ToolServiceInstance>,
  ctx?: DetachGateContext,
): Effect.Effect<DetachRound<C>, never> {
  return Effect.gen(function* () {
    const now = Date.now();
    const grantMatches: DetachGrantMatchFact[] = [];
    const grantExpirations: DetachGrantExpiredFact[] = [];
    const seenExpiredKeys = new Set<string>();

    const callCtx = {
      iteration,
      toolService,
      ...(ctx?.agentId !== undefined ? { agentId: ctx.agentId } : {}),
      ...(ctx?.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    };

    const collectGrantMatch = (c: C, verdict: ApprovalVerdict): void => {
      if (
        verdict.action === "allow" &&
        verdict.matchedGrantId !== undefined &&
        verdict.matchedGrantScope !== undefined &&
        verdict.matchedGrantTarget !== undefined
      ) {
        grantMatches.push({
          grantId: verdict.matchedGrantId,
          scope: verdict.matchedGrantScope,
          target: verdict.matchedGrantTarget,
          toolName: c.name,
          toolCallId: c.id,
        });
      }
    };

    const collectGrantExpired = (c: C, verdict: ApprovalVerdict): void => {
      if (verdict.action === "require-approval" && verdict.expiredGrant !== undefined) {
        const g = verdict.expiredGrant;
        const dedupeKey = `${g.id}\0${c.name}`;
        if (seenExpiredKeys.has(dedupeKey)) return;
        seenExpiredKeys.add(dedupeKey);
        grantExpirations.push({
          grantId: g.id,
          scope: g.scope,
          target: g.target,
          toolName: c.name,
          expiredReason: deriveExpiredReason(g, now),
          callsUsed: g.callsUsed,
          ...(g.maxCalls !== undefined ? { maxCalls: g.maxCalls } : {}),
        });
      }
    };

    if (policy.preJudge === undefined) {
      let firstIdx = -1;
      let firstVerdict: ApprovalVerdict | undefined;
      const items: PendingApprovalItem[] = [];

      for (let i = 0; i < calls.length; i++) {
        const c = calls[i]!;
        if (firstIdx !== -1 && isFinalAnswerCall(c)) continue;
        const verdict = yield* decideCallApproval(c.name, c.arguments, policy, callCtx);
        if (firstIdx === -1) {
          collectGrantMatch(c, verdict);
        }
        if (verdict.action !== "require-approval") continue;
        if ((yield* preflightToolIfSupported(toolService, c.name, c.arguments)) !== undefined) continue;
        collectGrantExpired(c, verdict);
        if (firstIdx === -1) {
          firstIdx = i;
          firstVerdict = verdict;
        }
        items.push(makePendingApprovalItem(c, verdict, crypto.randomUUID()));
      }

      if (firstIdx === -1) {
        return {
          runnable: calls,
          ...(grantMatches.length > 0 ? { grantMatches } : {}),
        };
      }

      const pauseBatch: PendingApprovalBatch = {
        batchId: crypto.randomUUID(),
        iteration,
        items,
      };
      return {
        ...splitAt(calls, firstIdx),
        ...(firstVerdict !== undefined ? { pauseVerdict: firstVerdict } : {}),
        pauseBatch,
        ...(grantMatches.length > 0 ? { grantMatches } : {}),
        ...(grantExpirations.length > 0 ? { grantExpirations } : {}),
      };
    }

    const outcomes = new Map<string, BlockApprovalOutcome>();
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      const verdict = yield* decideCallApproval(c.name, c.arguments, policy, callCtx);
      if (verdict.action !== "require-approval") {
        collectGrantMatch(c, verdict);
        continue;
      }
      if ((yield* preflightToolIfSupported(toolService, c.name, c.arguments)) !== undefined) continue;
      const answer = yield* askJudge(policy, {
        toolName: c.name,
        args: c.arguments,
        iteration,
        ...(verdict.effect !== undefined ? { effect: verdict.effect } : {}),
        ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
        ...(policy.timeoutMs !== undefined ? { timeoutMs: policy.timeoutMs } : {}),
        ...(verdict.pauseReasonKind !== undefined ? { pauseReasonKind: verdict.pauseReasonKind } : {}),
        ...(verdict.expiredGrant !== undefined ? { expiredGrant: verdict.expiredGrant } : {}),
        ...(verdict.safeFloor === true ? { safeFloor: true } : {}),
      });
      const withJudgment = answer.judgment !== undefined ? { judgment: answer.judgment } : {};
      if (answer.verdict === "approve") {
        outcomes.set(c.id, { gated: true, approved: true, ...withJudgment });
      } else if (answer.verdict === "deny") {
        outcomes.set(c.id, { gated: true, approved: false, message: handlerDeniedMessage(c.name, answer.reason), ...withJudgment });
      } else {
        collectGrantExpired(c, verdict);
        const pauseBatch: PendingApprovalBatch = {
          batchId: crypto.randomUUID(),
          iteration,
          items: [makePendingApprovalItem(c, verdict, crypto.randomUUID())],
        };
        return {
          ...splitAt(calls, i),
          pauseVerdict: verdict,
          pauseBatch,
          ...(answer.judgment !== undefined ? { pauseJudgment: answer.judgment } : {}),
          ...(outcomes.size > 0 ? { outcomes } : {}),
          ...(grantMatches.length > 0 ? { grantMatches } : {}),
          ...(grantExpirations.length > 0 ? { grantExpirations } : {}),
        };
      }
    }
    return {
      runnable: calls,
      ...(outcomes.size > 0 ? { outcomes } : {}),
      ...(grantMatches.length > 0 ? { grantMatches } : {}),
    };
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
 * Append all detach-gate ledger facts (`approval-judged`, `grant-matched`,
 * `grant-expired`) for a round onto `state.ledger` in one transition.
 */
export function recordDetachGateFacts<C extends GateCall>(
  state: KernelState,
  detach: DetachRound<C>,
): KernelState {
  let nextLedger = state.ledger;
  const iter = state.iteration + 1;
  if (detach.pauseJudgment !== undefined) {
    nextLedger = recordApprovalJudged(nextLedger, detach.pauseJudgment, iter);
  }
  if (detach.grantMatches !== undefined) {
    for (const m of detach.grantMatches) {
      nextLedger = recordGrantMatched(nextLedger, m, iter);
    }
  }
  if (detach.grantExpirations !== undefined) {
    for (const e of detach.grantExpirations) {
      nextLedger = recordGrantExpired(nextLedger, e, iter);
    }
  }
  return nextLedger !== state.ledger ? transitionState(state, { ledger: nextLedger }) : state;
}

/** Optional enriched pause metadata and grant ledger facts for {@link awaitingApprovalState}. */
export interface AwaitingApprovalExtra {
  readonly pauseVerdict?: ApprovalVerdict;
  readonly pauseBatch?: PendingApprovalBatch;
  readonly grantMatches?: readonly DetachGrantMatchFact[];
  readonly grantExpirations?: readonly DetachGrantExpiredFact[];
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
  extra?: AwaitingApprovalExtra,
): KernelState {
  const primaryGateId = extra?.pauseBatch?.items[0]?.gateId ?? crypto.randomUUID();
  const verdict = extra?.pauseVerdict;
  const awaitingApprovalFor: AwaitingApprovalMeta = {
    gateId: primaryGateId,
    toolName: call.name,
    args: call.arguments,
    ...(verdict?.effect !== undefined ? { effect: verdict.effect } : {}),
    ...(verdict?.reason !== undefined ? { reason: verdict.reason } : {}),
    ...(verdict?.pauseReasonKind !== undefined ? { pauseReasonKind: verdict.pauseReasonKind } : {}),
    ...(verdict?.expiredGrant !== undefined ? { expiredGrant: verdict.expiredGrant } : {}),
    ...(extra?.pauseBatch !== undefined ? { batch: extra.pauseBatch } : {}),
  };
  let nextLedger = state.ledger;
  const iter = state.iteration + 1;
  if (extra?.grantMatches !== undefined) {
    for (const m of extra.grantMatches) {
      nextLedger = recordGrantMatched(nextLedger, m, iter);
    }
  }
  if (extra?.grantExpirations !== undefined) {
    for (const e of extra.grantExpirations) {
      nextLedger = recordGrantExpired(nextLedger, e, iter);
    }
  }
  return transitionState(state, {
    ...(nextLedger !== state.ledger ? { ledger: nextLedger } : {}),
    meta: {
      ...state.meta,
      awaitingApprovalFor,
      pendingNativeToolCalls: [call, ...held],
    },
  });
}
