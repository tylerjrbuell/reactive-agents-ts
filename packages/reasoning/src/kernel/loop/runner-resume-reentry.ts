/**
 * runner-resume-reentry.ts — durable HITL resume re-entry seams.
 *
 * Decomposed VERBATIM from `runner.ts` (quality program Task 9 / GH #222):
 *   - `ApprovalReentry` + `resolveApprovalReentry` — formerly lines 131-160.
 *   - `runApprovalResumeReentry` — approval-gate re-entry, formerly lines 745-832.
 *   - `runInteractionResumeReentry` — request_user_input re-entry, formerly
 *     lines 834-886.
 *
 * runner.ts delegates to these functions and RE-EXPORTS `resolveApprovalReentry`
 * + `ApprovalReentry` so the stable `kernel/loop/runner.js` import surface is
 * unchanged (zero consumer edits). Since the move, the approval re-entry also
 * hands the calls held behind the paused one to the main loop ({@link heldCalls}).
 */
import { Effect, Either, Option } from "effect";
import { TrustGrantStore, type TrustGrantApprovalPayload } from "@reactive-agents/core";
import { LLMService } from "@reactive-agents/llm-provider";
import { currentFileRoot, parseRequest, type StructuredRequest, type ToolCallSpec } from "@reactive-agents/tools";
import { interactionExchange, structuredObservation } from "../capabilities/act/user-interaction.js";
import {
  transitionState,
  type KernelState,
  type KernelContext,
  type KernelInput,
  type KernelMessage,
} from "../../kernel/state/kernel-state.js";
import { handleActing } from "../capabilities/act/act.js";
import { withoutFinalAnswer, type AwaitingApprovalMeta } from "../capabilities/act/detach-gate.js";
import { recordGrantCreated } from "../ledger/emit.js";
import { toolCallArgsKey } from "../capabilities/reflect/tool-failure-streak.js";
import { pendingBatch } from "./pending-batch.js";
import { makeStep } from "../capabilities/sense/step-utils.js";
import { makeObservationResult } from "../utils/observation-helpers.js";

const HUMAN_DENIAL_GUIDANCE =
  "Denied by user — do not retry this or a similar command; proceed with existing evidence or report the block.";

function formatHumanDenialObservation(toolName: string, reason?: string): string {
  return `Action ${toolName} was denied by a human${reason ? `: ${reason}` : ""}. ${HUMAN_DENIAL_GUIDANCE}`;
}

function makeHumanDeniedActionStep(
  toolName: string,
  toolCallId: string,
  args: Record<string, unknown>,
) {
  return makeStep("action", `${toolName}(${JSON.stringify(args)})`, {
    toolUsed: toolName,
    toolCallId,
    toolCall: { id: toolCallId, name: toolName, arguments: args },
  });
}

function makeHumanDeniedStep(toolName: string, toolCallId: string, observation: string) {
  return makeStep("observation", observation, {
    toolUsed: toolName,
    toolCallId,
    observationResult: makeObservationResult(toolName, false, observation, {
      notExecuted: true,
      failureKind: "refused",
    }),
  });
}

/** Durable approval decision payload supplied on resume. */
export interface ApprovalDecisionInput {
  readonly gateId: string;
  readonly status: "approved" | "denied";
  readonly reason?: string;
  readonly grant?: TrustGrantApprovalPayload;
  readonly batchItemDecisions?: Readonly<
    Record<string, { readonly approve: boolean; readonly reason?: string }>
  >;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
}


/** How a resumed run re-enters at a pending approval gate. */
export interface ApprovalReentry {
  readonly action: "execute" | "observe" | "none";
  readonly call?: { readonly name: string; readonly arguments: unknown };
  readonly observation?: string;
}

/**
 * Map a stored approval gate + the human's decision to a re-entry action. Pure:
 * approved → execute the EXACT stored call (no LLM re-think, so the executed call
 * is the one the human saw — spec §7 determinism); denied → observe the denial so
 * the next think reacts; gateId mismatch → no-op (fall through to normal think).
 */
export function resolveApprovalReentry(
  gate: { readonly gateId: string; readonly toolName: string; readonly args: unknown },
  decision: { readonly gateId: string; readonly status: "approved" | "denied"; readonly reason?: string } | undefined,
): ApprovalReentry {
  if (!decision || decision.gateId !== gate.gateId) return { action: "none" };
  if (decision.status === "approved") {
    return { action: "execute", call: { name: gate.toolName, arguments: gate.args } };
  }
  return {
    action: "observe",
    observation: formatHumanDenialObservation(gate.toolName, decision.reason),
  };
}

/**
 * The calls behind the paused one in the checkpoint's pending batch, in order.
 * An older checkpoint carries the whole batch, final answer included, or no
 * batch at all: only what follows the paused call (same name and arguments) is
 * held, and no match holds nothing.
 */
function heldCalls(state: KernelState, gate: { readonly toolName: string; readonly args: unknown }): readonly ToolCallSpec[] {
  const pending = pendingBatch(state);
  const pausedKey = toolCallArgsKey((gate.args ?? {}) as Record<string, unknown>);
  const at = pending.findIndex((c) => c.name === gate.toolName && toolCallArgsKey(c.arguments) === pausedKey);
  return at < 0 ? [] : withoutFinalAnswer(pending.slice(at + 1));
}

function partitionHeldCalls(
  held: readonly ToolCallSpec[],
  gate: AwaitingApprovalMeta,
  batchItemDecisions: ApprovalDecisionInput["batchItemDecisions"],
): {
  readonly approved: readonly ToolCallSpec[];
  readonly denied: readonly { readonly call: ToolCallSpec; readonly reason?: string }[];
  readonly remaining: readonly ToolCallSpec[];
} {
  if (!batchItemDecisions || held.length === 0) {
    return { approved: [], denied: [], remaining: held };
  }
  const itemsByCallId = new Map<string, string>();
  for (const item of gate.batch?.items ?? []) {
    if (item.toolCallId !== undefined) {
      itemsByCallId.set(item.toolCallId, item.gateId);
    }
  }
  const approved: ToolCallSpec[] = [];
  const denied: { readonly call: ToolCallSpec; readonly reason?: string }[] = [];
  const remaining: ToolCallSpec[] = [];
  for (const call of held) {
    const itemGateId = itemsByCallId.get(call.id);
    const itemDecision =
      (itemGateId !== undefined ? batchItemDecisions[itemGateId] : undefined) ??
      batchItemDecisions[call.id];
    if (itemDecision && !itemDecision.approve) {
      denied.push({
        call,
        ...(itemDecision.reason !== undefined ? { reason: itemDecision.reason } : {}),
      });
    } else if (itemDecision && itemDecision.approve) {
      approved.push(call);
    } else {
      remaining.push(call);
    }
  }
  return { approved, denied, remaining };
}

function injectDeniedHeldCalls(
  state: KernelState,
  denied: readonly { readonly call: ToolCallSpec; readonly reason?: string }[],
): KernelState {
  if (denied.length === 0) return state;
  const addedMessages: KernelMessage[] = [];
  const addedSteps = [...state.steps];
  for (const entry of denied) {
    const observation = formatHumanDenialObservation(entry.call.name, entry.reason);
    addedMessages.push(
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: entry.call.id,
            name: entry.call.name,
            arguments: entry.call.arguments,
          },
        ],
      },
      {
        role: "tool_result",
        toolCallId: entry.call.id,
        toolName: entry.call.name,
        content: observation,
      },
    );
    addedSteps.push(
      makeHumanDeniedActionStep(entry.call.name, entry.call.id, entry.call.arguments),
      makeHumanDeniedStep(entry.call.name, entry.call.id, observation),
    );
  }
  return transitionState(state, {
    messages: [...state.messages, ...addedMessages],
    steps: addedSteps,
  });
}

function persistApprovalGrant(
  state: KernelState,
  decision: ApprovalDecisionInput,
  effectiveInput: KernelInput,
): Effect.Effect<KernelState, never> {
  const grantPayload = decision.grant;
  if (grantPayload === undefined) return Effect.succeed(state);
  return Effect.gen(function* () {
    const storeOpt = yield* Effect.serviceOption(TrustGrantStore);
    if (Option.isNone(storeOpt)) return state;
    const needsWorkspace =
      grantPayload.scope === "workspace" || grantPayload.target.startsWith("path:");
    const resolvedWs =
      grantPayload.workspaceRoot ??
      (needsWorkspace ? (decision.workspaceRoot ?? (yield* currentFileRoot)) : undefined);
    const ownerFallback =
      grantPayload.scope === "bot"
        ? (decision.agentId ??
            effectiveInput.agentId ??
            decision.sessionId ??
            effectiveInput.sessionId ??
            "bot")
        : (decision.sessionId ??
            effectiveInput.sessionId ??
            decision.agentId ??
            effectiveInput.agentId ??
            "session");
    const expiresAt =
      grantPayload.expiresAt !== undefined
        ? grantPayload.expiresAt
        : grantPayload.ttlMs !== undefined
          ? Date.now() + grantPayload.ttlMs
          : undefined;
    const savedOpt = yield* storeOpt.value
      .upsert({
        scope: grantPayload.scope,
        scopeOwnerId: grantPayload.scopeOwnerId ?? ownerFallback,
        ...(resolvedWs !== undefined && resolvedWs.length > 0
          ? { workspaceRoot: resolvedWs }
          : {}),
        target: grantPayload.target,
        ...(grantPayload.effectCeiling !== undefined
          ? { effectCeiling: grantPayload.effectCeiling }
          : {}),
        ...(grantPayload.annotationsHash !== undefined
          ? { annotationsHash: grantPayload.annotationsHash }
          : {}),
        ...(grantPayload.mcpTrustMode !== undefined
          ? { mcpTrustMode: grantPayload.mcpTrustMode }
          : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(grantPayload.maxCalls !== undefined ? { maxCalls: grantPayload.maxCalls } : {}),
        ...(grantPayload.maxCost !== undefined ? { maxCost: grantPayload.maxCost } : {}),
        ...(grantPayload.reason !== undefined ? { reason: grantPayload.reason } : {}),
      })
      .pipe(
        Effect.map(Option.some),
        Effect.catchAll(() => Effect.succeed(Option.none())),
      );
    if (Option.isNone(savedOpt)) return state;
    const saved = savedOpt.value;
    return transitionState(state, {
      ledger: recordGrantCreated(
        state.ledger,
        {
          grantId: saved.id,
          scope: saved.scope,
          target: saved.target,
          scopeOwnerId: saved.scopeOwnerId,
          ...(saved.workspaceRoot !== undefined ? { workspaceRoot: saved.workspaceRoot } : {}),
          ...(saved.expiresAt !== undefined ? { expiresAt: saved.expiresAt } : {}),
          ...(saved.maxCalls !== undefined ? { maxCalls: saved.maxCalls } : {}),
          ...(saved.maxCost !== undefined ? { maxCost: saved.maxCost } : {}),
        },
        state.iteration + 1,
      ),
    });
  });
}

/**
 * Approval-gate resume re-entry (Phase D).
 *
 * The decision applies to the paused call alone: `approvalBypass` is set only
 * while that one call acts. When `approvalDecision.grant` is present, it is
 * persisted once via `TrustGrantStore.upsert` and recorded as `grant-created`
 * on the run ledger before executing the primary call. Remaining held calls go
 * to the main loop as the pending batch with status `acting`, where
 * `handleActing` -> `gateDetachRound` atomically re-evaluates them against
 * `ToolPolicyGate` + `TrustGrantStore` inside the same resume pass.
 */
export function runApprovalResumeReentry(args: {
  readonly state: KernelState;
  readonly effectiveInput: KernelInput;
  readonly currentContext: KernelContext;
}): Effect.Effect<KernelState, never, LLMService> {
  return Effect.gen(function* () {
    let state = args.state;
    const { effectiveInput, currentContext } = args;

    // ── Durable HITL resume re-entry (Phase D) ───────────────────────────────
    // When resuming a checkpoint that paused at an approval gate, apply the
    // human's stored decision HERE — before the loop — so the gated step is
    // resolved without re-calling the LLM (spec §7 determinism). Approved:
    // execute the exact stored call once via the act capability, with
    // `approvalBypass` set so the gate does not re-pause it. Denied: inject the
    // denial as an LLM-visible message so the next think reacts. No-op on a
    // normal run (both fields undefined → zero cost).
    //
    // The paused checkpoint is a clean terminal state (act.ts terminate on
    // pause: status:"done", terminatedBy:"awaiting-approval", a sentinel
    // output). We MUST reset those terminal fields on resume — exactly as the
    // interaction re-entry directly below does — so the main loop re-runs and
    // synthesizes a real answer instead of returning the pause sentinel. The
    // "execute" branch happened to work without this reset (handleActing sets
    // status back to "acting"/"thinking" as a side effect), but the "observe"
    // (deny) branch does NOT run a tool: without the reset, status stayed
    // "done", the main loop was skipped, and denyRun returned "Run paused —
    // awaiting human approval." as the final answer. Reset unconditionally so
    // both branches re-enter the loop.
    if (state.meta.awaitingApprovalFor && effectiveInput.approvalDecision) {
      const gate = state.meta.awaitingApprovalFor;
      const decision = effectiveInput.approvalDecision;
      const primaryBatchDecision =
        decision.gateId === gate.gateId && decision.batchItemDecisions
          ? (decision.batchItemDecisions[gate.gateId] ??
              (gate.batch?.items[0]?.toolCallId !== undefined
                ? decision.batchItemDecisions[gate.batch.items[0].toolCallId]
                : undefined))
          : undefined;
      const effectiveDecision =
        primaryBatchDecision !== undefined
          ? {
              ...decision,
              status: primaryBatchDecision.approve ? ("approved" as const) : ("denied" as const),
              ...(primaryBatchDecision.reason !== undefined ? { reason: primaryBatchDecision.reason } : {}),
            }
          : decision;
      const reentry = resolveApprovalReentry(gate, effectiveDecision);
      const { approved: approvedHeld, denied: deniedHeld, remaining: held } = partitionHeldCalls(
        heldCalls(state, gate),
        gate,
        decision.batchItemDecisions,
      );
      if (reentry.action !== "none") {
        state = transitionState(state, {
          status: "thinking",
          output: null,
          meta: {
            ...state.meta,
            awaitingApprovalFor: undefined,
            pendingNativeToolCalls: undefined,
            terminatedBy: undefined,
            // Plan 9 item 9: the re-entry acts outside a pass; the first resumed
            // pass re-seeds the assessment instead of reusing the paused one.
            assessment: undefined,
          },
        });
      }
      if (decision.grant !== undefined && (reentry.action === "execute" || approvedHeld.length > 0)) {
        state = yield* persistApprovalGrant(state, decision, effectiveInput);
      }
      if (reentry.action === "observe" && reentry.observation) {
        // Inject the denial as an LLM-VISIBLE message pair (synthetic assistant
        // tool-call + tool_result), not only a step: prompt assembly
        // (fromKernelState) builds the EventLog from state.messages, NOT steps,
        // so a bare observation step is invisible to the next think and the
        // model would never learn its action was denied. Mirrors the
        // interaction re-entry's tool_result injection. The paused round's
        // conversation holds only the calls that ran, so state.messages has no
        // record of the gated call — synthesize the assistant-call + tool_result pair here
        // (keyed on the stored gateId) so the denial renders as that call's
        // result. Keep the observation step too, for the systems-observed
        // record (entropy/metrics/debrief).
        const observation = reentry.observation;
        const assistantCall: KernelMessage = {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: gate.gateId,
              name: gate.toolName,
              arguments: (gate.args ?? {}) as Record<string, unknown>,
            },
          ],
        };
        const toolResult: KernelMessage = {
          role: "tool_result",
          toolCallId: gate.gateId,
          toolName: gate.toolName,
          content: observation,
        };
        state = transitionState(state, {
          messages: [...state.messages, assistantCall, toolResult],
          steps: [
            ...state.steps,
            makeHumanDeniedActionStep(gate.toolName, gate.gateId, (gate.args ?? {}) as Record<string, unknown>),
            makeHumanDeniedStep(gate.toolName, gate.gateId, observation),
          ],
        });
      }
      const approvedCallsToExecute: ToolCallSpec[] = [
        ...(reentry.action === "execute" && reentry.call
          ? [
              {
                id: crypto.randomUUID(),
                name: reentry.call.name,
                arguments: (reentry.call.arguments ?? {}) as Record<string, unknown>,
              },
            ]
          : []),
        ...approvedHeld,
      ];
      if (approvedCallsToExecute.length > 0) {
        state = transitionState(state, {
          meta: {
            ...state.meta,
            approvalBypass: true,
            pendingNativeToolCalls: approvedCallsToExecute,
          },
        });
        state = yield* handleActing(state, currentContext);
        state = transitionState(state, {
          meta: { ...state.meta, approvalBypass: undefined },
        });
      }
      if (reentry.action !== "none" && deniedHeld.length > 0 && state.status === "thinking") {
        state = injectDeniedHeldCalls(state, deniedHeld);
      }
      if (reentry.action !== "none" && held.length > 0 && state.status === "thinking") {
        state = transitionState(state, {
          status: "acting",
          meta: { ...state.meta, pendingNativeToolCalls: held },
        });
      }
    }
    return state;
  });
}

function storedRequest(schemaJson: string): StructuredRequest | undefined {
  try {
    const parsed = parseRequest(JSON.parse(schemaJson));
    return Either.isRight(parsed) ? parsed.right : undefined;
  } catch {
    return undefined;
  }
}

export function runInteractionResumeReentry(args: {
  readonly state: KernelState;
  readonly effectiveInput: KernelInput;
}): Effect.Effect<KernelState, never, never> {
  return Effect.gen(function* () {
    let state = args.state;
    const { effectiveInput } = args;

    // ── Durable interaction resume re-entry (Task 10) ────────────────────────
    // Mirrors the approval re-entry directly above for the request_user_input
    // rail. When resuming a checkpoint that paused for user interaction, inject
    // the human's stored response HERE — before the loop — as an observation the
    // next think reacts to, then clear `meta.awaitingInteractionFor`. Unlike
    // approvals there is NO execute/skip branch: an interaction response is
    // ALWAYS injected as the pending call's result. The paused checkpoint carries
    // `status:"done"` + a sentinel output (act.ts terminate on pause), so we also
    // reset the terminal fields — status back to "thinking", output/terminatedBy
    // cleared — so the main loop re-runs and synthesizes a fresh answer from the
    // injected response instead of returning the pause sentinel. No-op on a
    // normal run (both fields undefined → zero cost).
    if (state.meta.awaitingInteractionFor && effectiveInput.interactionResponse) {
      const pending = state.meta.awaitingInteractionFor;
      const response = effectiveInput.interactionResponse;
      if (response.interactionId === pending.interactionId) {
        // The act gate paused BEFORE assembleConversation ran, so state.messages
        // has no record of the request_user_input call. Synthesize the
        // assistant-call + tool_result pair here so the prompt-assembly path
        // (fromKernelState builds the EventLog from state.messages, NOT steps)
        // renders the human's answer as the pending call's result. A plain
        // observation step alone would be invisible to the LLM prompt.
        // Same pair the live ask-user path writes (act/user-interaction.ts).
        // A structured pause stored its typed questions in `schemaJson`: validate
        // the id-keyed answer map against them; invalid answers become an error
        // the model can act on (re-ask) instead of a silently wrong answer.
        const stored = pending.kind === "structured" ? storedRequest(pending.schemaJson) : undefined;
        const observation = stored
          ? structuredObservation(stored, response.valueJson).observation
          : `The user responded: ${response.valueJson}`;
        const exchange = interactionExchange(
          pending.interactionId,
          stored
            ? { questions: stored.questions }
            : { kind: pending.kind, prompt: pending.prompt },
          observation,
        );
        state = transitionState(state, {
          status: "thinking",
          output: null,
          messages: [...state.messages, ...exchange],
          steps: [...state.steps, makeStep("observation", observation)],
          meta: {
            ...state.meta,
            awaitingInteractionFor: undefined,
            terminatedBy: undefined,
            assessment: undefined, // re-seeded by the first resumed pass (Plan 9 item 9)
          },
        });
      }
    }
    return state;
  });
}
