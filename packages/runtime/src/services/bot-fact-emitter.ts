/**
 * bot-fact-emitter.ts — Fail-safe EventBus emitter for persistent bot fact events.
 *
 * Uses `Effect.serviceOption(EventBus)` so callers keep `R = never` and never
 * fail when EventBus is absent from the Effect context.
 */
import { Effect, Option } from "effect";
import { EventBus, type AgentEvent } from "@reactive-agents/core";

/** Union of the 5 persistent bot fact `AgentEvent` variants. */
export type BotFactAgentEvent = Extract<
  AgentEvent,
  {
    readonly _tag:
      | "BotHomeFact"
      | "WorkItemFact"
      | "WakeupBoundaryFact"
      | "DecisionGateFact"
      | "WaitServiceFact";
  }
>;

/**
 * Publish a persistent bot fact event onto the optional {@link EventBus} in context.
 *
 * - Preserves `R = never` and `E = never` so callers never widen their Effect signature.
 * - Silently no-ops when `EventBus` is absent from the context.
 * - Swallows any unexpected publish error so fact projection never breaks state transitions.
 *
 * @param event - Persistent bot fact event to publish
 */
export function emitBotFact(event: BotFactAgentEvent): Effect.Effect<void, never, never> {
  return Effect.serviceOption(EventBus).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (bus) => bus.publish(event).pipe(Effect.catchAll(() => Effect.void)),
      }),
    ),
    Effect.catchAll(() => Effect.void),
  );
}

/** Structural subset of a work item needed to emit {@link WorkItemFact}. */
export interface WorkItemFactSource {
  readonly workItemId: string;
  readonly agentId: string;
  readonly status: string;
  readonly version: number;
  readonly runId?: string;
}

/** Emit a `WorkItemFact` for work item creation (`action: "created"`). */
export function emitWorkItemCreated(
  item: WorkItemFactSource,
  timestamp: number,
  reason?: string,
  actor?: string,
): Effect.Effect<void, never, never> {
  return emitBotFact({
    _tag: "WorkItemFact",
    ...(item.runId !== undefined ? { runId: item.runId } : {}),
    agentId: item.agentId,
    workItemId: item.workItemId,
    action: "created",
    fromStatus: null,
    toStatus: item.status,
    version: item.version,
    ...(reason !== undefined ? { reason } : {}),
    ...(actor !== undefined ? { actor } : {}),
    timestamp,
  });
}

/** Emit a `WorkItemFact` for a transition (`transitioned`, `completed`, or `cancelled`). */
export function emitWorkItemTransitioned(
  item: WorkItemFactSource,
  fromStatus: string,
  timestamp: number,
  reason?: string,
  actor?: string,
): Effect.Effect<void, never, never> {
  const action =
    item.status === "done"
      ? "completed"
      : item.status === "cancelled"
        ? "cancelled"
        : "transitioned";
  return emitBotFact({
    _tag: "WorkItemFact",
    ...(item.runId !== undefined ? { runId: item.runId } : {}),
    agentId: item.agentId,
    workItemId: item.workItemId,
    action,
    fromStatus,
    toStatus: item.status,
    version: item.version,
    ...(reason !== undefined ? { reason } : {}),
    ...(actor !== undefined ? { actor } : {}),
    timestamp,
  });
}

/** Structural subset of a decision gate needed to emit {@link DecisionGateFact}. */
export interface DecisionGateFactSource {
  readonly gateId: string;
  readonly workItemId: string;
  readonly kind: "approval" | "interaction" | "decision";
  readonly runId?: string;
  readonly decision?: "approved" | "denied";
  readonly decidedBy?: string;
  readonly reason?: string;
}

/** Emit a `DecisionGateFact` when a gate is opened. */
export function emitDecisionGateOpened(
  gate: DecisionGateFactSource,
  agentId: string | undefined,
  timestamp: number,
): Effect.Effect<void, never, never> {
  return emitBotFact({
    _tag: "DecisionGateFact",
    ...(gate.runId !== undefined ? { runId: gate.runId } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    gateId: gate.gateId,
    workItemId: gate.workItemId,
    kind: gate.kind,
    action: "opened",
    timestamp,
  });
}

/** Emit a `DecisionGateFact` when a gate is answered. */
export function emitDecisionGateAnswered(
  gate: DecisionGateFactSource,
  agentId: string | undefined,
  timestamp: number,
): Effect.Effect<void, never, never> {
  return emitBotFact({
    _tag: "DecisionGateFact",
    ...(gate.runId !== undefined ? { runId: gate.runId } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    gateId: gate.gateId,
    workItemId: gate.workItemId,
    kind: gate.kind,
    action: "answered",
    ...(gate.decision !== undefined ? { decision: gate.decision } : {}),
    ...(gate.decidedBy !== undefined ? { decidedBy: gate.decidedBy } : {}),
    ...(gate.reason !== undefined ? { reason: gate.reason } : {}),
    timestamp,
  });
}

/** Emit a `DecisionGateFact` when a gate is cancelled. */
export function emitDecisionGateCancelled(
  gate: DecisionGateFactSource,
  agentId: string | undefined,
  timestamp: number,
  reason?: string,
): Effect.Effect<void, never, never> {
  return emitBotFact({
    _tag: "DecisionGateFact",
    ...(gate.runId !== undefined ? { runId: gate.runId } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    gateId: gate.gateId,
    workItemId: gate.workItemId,
    kind: gate.kind,
    action: "cancelled",
    ...(reason !== undefined ? { reason } : {}),
    timestamp,
  });
}
