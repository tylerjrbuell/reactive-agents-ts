/**
 * batch-approval.ts — Atomic multi-tool batch approval resolution (Arc 2, GH #327).
 *
 * When a single assistant turn (or parallel batch) requests multiple tool calls
 * and one or more require block-mode approval (including live `detach` waits,
 * which compile to `mode: "block"` + `liveApprovalDecider`), ALL gated calls in
 * the batch MUST be resolved BEFORE any sibling tool invokes `ToolService.execute`:
 *
 *   1. No out-of-order execution: an ungated sibling never runs while a gated
 *      sibling is still awaiting human approval.
 *   2. No partial execution on denial: if ANY gated call in the batch is denied
 *      (explicitly, by missing decider, by handler throw/defect, or by timeout),
 *      the entire batch is aborted atomically — zero siblings execute, and every
 *      member receives an honest `notExecuted` refusal observation so native-FC
 *      tool_use/tool_result pairing stays valid.
 *   3. Single prompt per call: pre-resolved outcomes are threaded via
 *      `ToolObserveConfig.preResolvedApprovals` so `executeToolAndObserve` §1c
 *      reuses the decision without prompting twice.
 */
import { Effect, Option } from "effect";
import {
  canonicalToolArgsJson,
  toolEffectIdentityKey,
} from "@reactive-agents/core";
import { getRunSlot, recoveredToolEffectsSlot } from "@reactive-agents/core/internal/run-scope";
import type { ToolCallSpec } from "@reactive-agents/tools";
import { RunEnvelope } from "../../envelope/run-envelope.js";
import {
  decideCallApproval,
  preflightGatedCall,
  resolveBlockApproval,
  type BlockApprovalOutcome,
  type ResolvedApprovalPolicy,
} from "./approval-gate.js";
import type { KernelInput, KernelState, ToolServiceInstance } from "../../state/kernel-state.js";

/** One call participating in an atomic batch-approval pre-check. */
export interface BatchApprovalCall {
  readonly callId: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
}

/** Optional filters for calls that do not enter the approval gate (policy-blocked, meta, etc.). */
export interface BatchApprovalOptions {
  readonly skipCallIds?: ReadonlySet<string>;
  readonly agentId?: string;
  readonly sessionId?: string;
}

/**
 * Resolve all block-mode approval gates for a multi-tool batch UP FRONT before
 * any member executes. Returns `undefined` when no batch gating applies (single
 * call, non-block policy, or zero gated members), or a `callId → outcome` map
 * covering every gated call (and every non-skipped sibling if the batch aborted).
 */
export function resolveBatchBlockApprovals(
  calls: readonly BatchApprovalCall[],
  policy: ResolvedApprovalPolicy | undefined,
  ctx: { readonly iteration: number; readonly agentId?: string; readonly sessionId?: string },
  toolService: Option.Option<ToolServiceInstance>,
  options?: BatchApprovalOptions,
): Effect.Effect<ReadonlyMap<string, BlockApprovalOutcome> | undefined, never> {
  if (policy?.mode !== "block" || calls.length <= 1) {
    return Effect.succeed(undefined);
  }

  return Effect.gen(function* () {
    const recoveredEffects = yield* getRunSlot(recoveredToolEffectsSlot);
    const skip = options?.skipCallIds;

    // Step 1: Identify calls that actually enter the approval gate (skipping
    // already-blocked calls, already-recovered durable effects, and preflight
    // refusals — matching executeToolAndObserve §1b–§1c's exact order).
    const gatedCalls: BatchApprovalCall[] = [];
    const eligibleCalls: BatchApprovalCall[] = [];

    for (const call of calls) {
      if (skip?.has(call.callId)) continue;
      eligibleCalls.push(call);

      const recoveredKey = toolEffectIdentityKey(call.toolName, canonicalToolArgsJson(call.args));
      if (recoveredEffects?.get(recoveredKey)?.status === "succeeded") continue;

      const verdict = yield* decideCallApproval(call.toolName, call.args, policy, {
        iteration: ctx.iteration,
        toolService,
        ...(ctx.agentId !== undefined ? { agentId: ctx.agentId } : {}),
        ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
      });
      if (verdict.action === "allow") continue;

      // A policy deny enters Step 2 as a denial (atomic abort); only calls that
      // would be put to a human are preflighted.
      if (verdict.action === "require-approval") {
        const preflightRefusal = yield* preflightGatedCall(
          toolService,
          call.toolName,
          call.args,
          policy,
          ctx.iteration,
          { agentId: ctx.agentId, sessionId: ctx.sessionId },
        );
        if (preflightRefusal !== undefined) continue;
      }

      gatedCalls.push(call);
    }

    if (gatedCalls.length === 0) return undefined;

    // Step 2: Decide every gated call sequentially BEFORE any tool executes.
    // Short-circuit on the first denial so remaining gated calls are not prompted.
    const outcomes = new Map<string, BlockApprovalOutcome>();
    let deniedCallId: string | undefined;
    let deniedToolName: string | undefined;

    for (const gated of gatedCalls) {
      const outcome = yield* resolveBlockApproval(gated.toolName, gated.args, policy, {
        iteration: ctx.iteration,
        toolService,
        ...(ctx.agentId !== undefined ? { agentId: ctx.agentId } : {}),
        ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
      });
      outcomes.set(gated.callId, outcome);
      if (outcome.gated && !outcome.approved) {
        deniedCallId = gated.callId;
        deniedToolName = gated.toolName;
        break;
      }
    }

    // Step 3: Atomic batch abort on denial — no sibling in the same batch may
    // execute (including earlier gated calls that were approved before a later
    // sibling was denied).
    if (deniedToolName !== undefined) {
      for (const call of eligibleCalls) {
        if (call.callId === deniedCallId) continue;
        outcomes.set(call.callId, {
          gated: true,
          approved: false,
          message:
            `[Batch aborted — sibling tool "${deniedToolName}" was denied by the approval gate. ` +
            `Blocked — "${call.toolName}" did not run.]`,
        });
      }
    }

    return outcomes;
  });
}

/**
 * Turn-level wrapper for `act.ts`: resolves block-mode approvals across ALL
 * pending tool calls in a single assistant turn before any serial or parallel
 * sub-batch runs. Reads `RunEnvelope.rails.approvalPolicy` (falling back to
 * `input.approvalPolicy`).
 */
export function resolveTurnBlockApprovals(args: {
  readonly calls: readonly ToolCallSpec[];
  readonly healCall: (raw: ToolCallSpec) => { readonly succeeded: boolean; readonly call: ToolCallSpec };
  readonly input: KernelInput;
  readonly state: KernelState;
  readonly toolService: Option.Option<ToolServiceInstance>;
  readonly isBlockedByPolicy: (toolName: string) => boolean;
  readonly isHandledInline: (toolName: string) => boolean;
}): Effect.Effect<ReadonlyMap<string, BlockApprovalOutcome> | undefined, never> {
  return Effect.gen(function* () {
    const envelopeOpt = yield* Effect.serviceOption(RunEnvelope);
    const policy = Option.getOrUndefined(envelopeOpt)?.rails.approvalPolicy ?? args.input.approvalPolicy;

    // Detach-mode approval resume (Item 289 / B1): `runner-resume-reentry.ts`
    // sets `approvalBypass: true` exclusively for the human-approved call(s)
    // being re-executed on resume, then clears it immediately after `handleActing`.
    // Pass `{ gated: true, approved: true }` via `preResolvedApprovals` so
    // `executeToolAndObserve` wraps the execution with a one-shot
    // `PreApprovedToolCallGrant` (`withPreApprovedToolCall`), preventing
    // `ToolService.execute` from failing closed when no `ToolApprovalGate` is
    // attached. Unapproved / denied / policy-blocked calls never reach here.
    if (args.state.meta.approvalBypass === true && (policy === undefined || policy.mode === "detach")) {
      const resumedApproved = new Map<string, BlockApprovalOutcome>();
      for (const raw of args.calls) {
        const healed = args.healCall(raw);
        const tc = healed.succeeded ? healed.call : raw;
        if (args.isBlockedByPolicy(tc.name) || args.isHandledInline(tc.name)) continue;
        resumedApproved.set(tc.id, { gated: true, approved: true });
      }
      return resumedApproved.size > 0 ? resumedApproved : undefined;
    }

    if (args.calls.length <= 1) return undefined;
    if (policy?.mode !== "block") return undefined;

    const batchCalls: BatchApprovalCall[] = [];
    const skipCallIds = new Set<string>();

    for (const raw of args.calls) {
      const healed = args.healCall(raw);
      const tc = healed.succeeded ? healed.call : raw;
      batchCalls.push({
        callId: tc.id,
        toolName: tc.name,
        args: (tc.arguments ?? {}) as Record<string, unknown>,
      });
      if (args.isBlockedByPolicy(tc.name) || args.isHandledInline(tc.name)) {
        skipCallIds.add(tc.id);
      }
    }

    return yield* resolveBatchBlockApprovals(
      batchCalls,
      policy,
      { iteration: args.state.iteration, agentId: args.input.agentId, sessionId: args.input.sessionId },
      args.toolService,
      { skipCallIds },
    );
  });
}
