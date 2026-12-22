/**
 * in-memory-run-ledger-facts.ts — Map-backed {@link RunLedgerFactsStore} for the
 * in-memory RunStore. Same state machine, optimistic concurrency, single-active
 * gate rule and fact emission as the SQLite `makeRunLedgerFactsStore`, with no
 * database. Every method body runs synchronously inside one Effect step, so the
 * SQLite "changed concurrently" re-check branches cannot occur and are omitted.
 */
import { Effect, Schema } from "effect";
import { randomUUID } from "node:crypto";
import {
  emitDecisionGateAnswered,
  emitDecisionGateCancelled,
  emitDecisionGateOpened,
  emitWorkItemCreated,
  emitWorkItemTransitioned,
} from "./bot-fact-emitter.js";
import {
  canonicalJson,
  decodeFact,
  DecisionGateApprovalChoiceSchema,
  DecisionGateConflictError,
  DecisionGateNotFoundError,
  DecisionGateSchema,
  isValidWorkItemTransition,
  PositiveIntSchema,
  RunLedgerValidationError,
  StimulusEvaluatedSchema,
  WorkItemAlreadyExistsError,
  WorkItemInvalidTransitionError,
  WorkItemNotFoundError,
  WorkItemSchema,
  WorkItemStatusSchema,
  WorkItemTransitionSchema,
  WorkItemVersionConflictError,
  type DecisionGate,
  type RunLedgerFactsStore,
  type StimulusEvaluated,
  type WorkItem,
  type WorkItemTransition,
} from "./run-ledger-facts.js";

/**
 * Rows a settled {@link DecisionGate} writes through to: the linked Arc 2
 * approval and interaction primitives owned by the run store.
 */
export interface LedgerLinkedRows {
  /** Settle the pending approval `(runId, gateId)`; no-op when none is pending. */
  readonly settleApproval: (
    runId: string,
    gateId: string,
    status: "approved" | "denied",
    reason: string | undefined,
    decidedAt: number,
  ) => void;
  /** Answer the pending interaction `(runId, interactionId)`; no-op when none is pending. */
  readonly settleInteraction: (runId: string, interactionId: string, valueJson: string, decidedAt: number) => void;
}

/** Deep-copy JSON-shaped data, as the SQLite JSON columns do on write and read. */
const jsonCopy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Copy a work item (metadata is JSON data). */
const copyItem = (item: WorkItem): WorkItem =>
  item.metadata === undefined ? { ...item } : { ...item, metadata: jsonCopy(item.metadata) };

/** Copy a gate (options and answer are JSON data). */
const copyGate = (gate: DecisionGate): DecisionGate => ({
  ...gate,
  ...(gate.options !== undefined ? { options: [...gate.options] } : {}),
  ...(gate.answer !== undefined ? { answer: jsonCopy(gate.answer) } : {}),
});

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Construct the {@link RunLedgerFactsStore} operations over in-process maps. */
export function makeInMemoryRunLedgerFactsStore(
  linked: LedgerLinkedRows,
  now: () => number = () => Date.now(),
): RunLedgerFactsStore {
  const items = new Map<string, WorkItem>();
  const transitions: WorkItemTransition[] = [];
  const gates = new Map<string, DecisionGate>();
  const facts: StimulusEvaluated[] = [];

  const activeGateOf = (workItemId: string): DecisionGate | undefined =>
    [...gates.values()]
      .filter((g) => g.workItemId === workItemId && g.status === "pending")
      .sort((a, b) => a.createdAt - b.createdAt || byString(a.gateId, b.gateId))[0];

  return {
    createWorkItem: (input) =>
      Effect.gen(function* () {
        const ts = input.timestamp ?? now();
        const item = yield* decodeFact(
          WorkItemSchema,
          {
            workItemId: input.workItemId, agentId: input.agentId, title: input.title,
            ...(input.description !== undefined ? { description: input.description } : {}),
            status: input.status ?? "planned", version: 1,
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
            ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
            createdAt: ts, updatedAt: ts,
          },
          "work_item",
        );
        const initialTransition = yield* decodeFact(
          WorkItemTransitionSchema,
          {
            workItemId: item.workItemId, fromStatus: null, toStatus: item.status, version: 1,
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            ...(item.runId !== undefined ? { runId: item.runId } : {}),
            ...(input.actor !== undefined ? { actor: input.actor } : {}),
            timestamp: ts,
          },
          "work_item",
        );
        if (items.has(item.workItemId)) {
          return yield* Effect.fail(new WorkItemAlreadyExistsError({
            workItemId: item.workItemId, message: `WorkItem "${item.workItemId}" already exists.`,
          }));
        }
        items.set(item.workItemId, copyItem(item));
        transitions.push(initialTransition);
        yield* emitWorkItemCreated(item, ts, input.reason, input.actor);
        return item;
      }),

    getWorkItem: (workItemId) =>
      Effect.sync(() => {
        const item = items.get(workItemId);
        return item !== undefined ? copyItem(item) : undefined;
      }),

    listWorkItems: (filter) =>
      Effect.sync(() =>
        [...items.values()]
          .filter(
            (i) =>
              (filter?.agentId === undefined || i.agentId === filter.agentId) &&
              (filter?.status === undefined || i.status === filter.status) &&
              (filter?.runId === undefined || i.runId === filter.runId),
          )
          .sort((a, b) => b.updatedAt - a.updatedAt || byString(a.workItemId, b.workItemId))
          .map(copyItem),
      ),

    transitionWorkItem: (input) =>
      Effect.gen(function* () {
        const expectedVersion = yield* decodeFact(PositiveIntSchema, input.expectedVersion, "work_item");
        const toStatus = yield* decodeFact(WorkItemStatusSchema, input.toStatus, "work_item");
        const ts = yield* decodeFact(Schema.Finite, input.timestamp ?? now(), "work_item");

        const stored = items.get(input.workItemId);
        if (stored === undefined) {
          return yield* Effect.fail(new WorkItemNotFoundError({
            workItemId: input.workItemId, message: `WorkItem "${input.workItemId}" not found.`,
          }));
        }
        const current = copyItem(stored);
        if (current.version !== expectedVersion) {
          return yield* Effect.fail(new WorkItemVersionConflictError({
            workItemId: current.workItemId, expectedVersion, actualVersion: current.version,
            message: `WorkItem "${current.workItemId}" version conflict: expected ${expectedVersion}, actual ${current.version}.`,
          }));
        }
        if (!isValidWorkItemTransition(current.status, toStatus)) {
          return yield* Effect.fail(new WorkItemInvalidTransitionError({
            workItemId: current.workItemId, fromStatus: current.status, toStatus,
            message: `Invalid WorkItem transition for "${current.workItemId}": "${current.status}" -> "${toStatus}".`,
          }));
        }

        const nextVersion = expectedVersion + 1;
        const nextDescription = input.description ?? current.description;
        const nextRunId = input.runId ?? current.runId;
        const nextMetadata = input.metadata ?? current.metadata;
        const nextItem = yield* decodeFact(
          WorkItemSchema,
          {
            workItemId: current.workItemId, agentId: current.agentId,
            title: input.title ?? current.title,
            ...(nextDescription !== undefined ? { description: nextDescription } : {}),
            status: toStatus, version: nextVersion,
            ...(nextRunId !== undefined ? { runId: nextRunId } : {}),
            ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
            createdAt: current.createdAt, updatedAt: ts,
          },
          "work_item",
        );
        const transition = yield* decodeFact(
          WorkItemTransitionSchema,
          {
            workItemId: nextItem.workItemId, fromStatus: current.status,
            toStatus: nextItem.status, version: nextVersion,
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            ...(nextRunId !== undefined ? { runId: nextRunId } : {}),
            ...(input.actor !== undefined ? { actor: input.actor } : {}),
            timestamp: ts,
          },
          "work_item",
        );
        items.set(nextItem.workItemId, copyItem(nextItem));
        transitions.push(transition);
        yield* emitWorkItemTransitioned(nextItem, current.status, ts, input.reason, input.actor);
        return nextItem;
      }),

    listWorkItemTransitions: (workItemId) =>
      Effect.sync(() =>
        transitions.filter((t) => t.workItemId === workItemId).sort((a, b) => a.version - b.version).map((t) => ({ ...t })),
      ),

    openDecisionGate: (input) =>
      Effect.gen(function* () {
        const ts = input.timestamp ?? now();
        const gate = yield* decodeFact(
          DecisionGateSchema,
          {
            gateId: input.gateId, workItemId: input.workItemId, kind: input.kind, prompt: input.prompt,
            ...(input.options !== undefined ? { options: input.options } : {}),
            status: "pending",
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
            ...(input.approvalGateId !== undefined ? { approvalGateId: input.approvalGateId } : {}),
            ...(input.interactionId !== undefined ? { interactionId: input.interactionId } : {}),
            createdAt: ts,
          },
          "decision_gate",
        );
        const item = items.get(gate.workItemId);
        if (item === undefined) {
          return yield* Effect.fail(new WorkItemNotFoundError({
            workItemId: gate.workItemId, message: `WorkItem "${gate.workItemId}" not found.`,
          }));
        }
        const existingById = gates.get(gate.gateId);
        if (existingById !== undefined) {
          return yield* Effect.fail(new DecisionGateConflictError({
            reason: "duplicate-gate-id", gateId: gate.gateId, workItemId: gate.workItemId,
            existingGateId: existingById.gateId, message: `DecisionGate "${gate.gateId}" already exists.`,
          }));
        }
        const active = activeGateOf(gate.workItemId);
        if (active !== undefined) {
          return yield* Effect.fail(new DecisionGateConflictError({
            reason: "active-gate-exists", gateId: gate.gateId, workItemId: gate.workItemId,
            existingGateId: active.gateId,
            message: `WorkItem "${gate.workItemId}" already has an active pending DecisionGate "${active.gateId}".`,
          }));
        }
        gates.set(gate.gateId, copyGate(gate));
        yield* emitDecisionGateOpened(gate, item.agentId, ts);
        return gate;
      }),

    getDecisionGate: (gateId) =>
      Effect.sync(() => {
        const gate = gates.get(gateId);
        return gate !== undefined ? copyGate(gate) : undefined;
      }),

    getActiveDecisionGate: (workItemId) =>
      Effect.sync(() => {
        const gate = activeGateOf(workItemId);
        return gate !== undefined ? copyGate(gate) : undefined;
      }),

    listDecisionGates: (filter) =>
      Effect.sync(() =>
        [...gates.values()]
          .filter(
            (g) =>
              (filter?.workItemId === undefined || g.workItemId === filter.workItemId) &&
              (filter?.status === undefined || g.status === filter.status) &&
              (filter?.runId === undefined || g.runId === filter.runId),
          )
          .sort((a, b) => a.createdAt - b.createdAt || byString(a.gateId, b.gateId))
          .map(copyGate),
      ),

    answerDecisionGate: (input) =>
      Effect.gen(function* () {
        if (input.decision !== undefined) {
          yield* decodeFact(DecisionGateApprovalChoiceSchema, input.decision, "decision_gate");
        }
        const ts = yield* decodeFact(Schema.Finite, input.timestamp ?? now(), "decision_gate");
        const stored = gates.get(input.gateId);
        if (stored === undefined) {
          return yield* Effect.fail(new DecisionGateNotFoundError({
            gateId: input.gateId, message: `DecisionGate "${input.gateId}" not found.`,
          }));
        }
        const existing = copyGate(stored);
        if (existing.status === "cancelled") {
          return yield* Effect.fail(new DecisionGateConflictError({
            reason: "gate-cancelled", gateId: existing.gateId, workItemId: existing.workItemId,
            message: `DecisionGate "${existing.gateId}" was cancelled and cannot be answered.`,
          }));
        }
        if (existing.status === "answered") {
          const same =
            existing.decision === input.decision &&
            canonicalJson(existing.answer) === canonicalJson(input.answer);
          if (same) return { gate: existing, idempotent: true };
          return yield* Effect.fail(new DecisionGateConflictError({
            reason: "already-answered-differently", gateId: existing.gateId, workItemId: existing.workItemId,
            message: `DecisionGate "${existing.gateId}" was already answered with a different decision or answer.`,
          }));
        }

        const updated = yield* decodeFact(
          DecisionGateSchema,
          {
            ...existing, status: "answered",
            ...(input.decision !== undefined ? { decision: input.decision } : {}),
            ...(input.answer !== undefined ? { answer: input.answer } : {}),
            ...(input.decidedBy !== undefined ? { decidedBy: input.decidedBy } : {}),
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            decidedAt: ts,
          },
          "decision_gate",
        );
        gates.set(updated.gateId, copyGate(updated));

        if (updated.runId !== undefined && updated.approvalGateId !== undefined && updated.decision !== undefined) {
          linked.settleApproval(updated.runId, updated.approvalGateId, updated.decision, updated.reason, ts);
        }
        if (updated.runId !== undefined && updated.interactionId !== undefined) {
          const valueJson = JSON.stringify(
            updated.answer !== undefined
              ? updated.answer
              : updated.decision !== undefined ? { decision: updated.decision } : null,
          );
          linked.settleInteraction(updated.runId, updated.interactionId, valueJson, ts);
        }
        yield* emitDecisionGateAnswered(updated, items.get(updated.workItemId)?.agentId, ts);
        return { gate: updated, idempotent: false };
      }),

    cancelDecisionGate: (gateId, reason, timestamp) =>
      Effect.gen(function* () {
        const stored = gates.get(gateId);
        if (stored === undefined) {
          return yield* Effect.fail(new DecisionGateNotFoundError({
            gateId, message: `DecisionGate "${gateId}" not found.`,
          }));
        }
        const existing = copyGate(stored);
        if (existing.status === "cancelled") return existing;
        if (existing.status === "answered") {
          return yield* Effect.fail(new DecisionGateConflictError({
            reason: "already-answered", gateId: existing.gateId, workItemId: existing.workItemId,
            message: `DecisionGate "${existing.gateId}" is already answered and cannot be cancelled.`,
          }));
        }
        const ts = timestamp ?? now();
        const cancelled: DecisionGate = {
          ...existing, status: "cancelled",
          ...(reason !== undefined ? { reason } : {}), decidedAt: ts,
        };
        gates.set(gateId, copyGate(cancelled));
        yield* emitDecisionGateCancelled(existing, items.get(existing.workItemId)?.agentId, ts, reason);
        return cancelled;
      }),

    recordStimulusEvaluated: (input) =>
      Effect.gen(function* () {
        const ts = input.timestamp ?? now();
        const fact = yield* decodeFact(
          StimulusEvaluatedSchema,
          {
            evaluationId: input.evaluationId ?? randomUUID(),
            ruleId: input.ruleId, entityKey: input.entityKey, stateHash: input.stateHash,
            outcome: input.outcome, reason: input.reason, timestamp: ts,
            ...(input.workItemId !== undefined ? { workItemId: input.workItemId } : {}),
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
            ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
          },
          "stimulus_evaluated",
        );
        if (facts.some((f) => f.evaluationId === fact.evaluationId)) {
          return yield* Effect.fail(new RunLedgerValidationError({
            entity: "stimulus_evaluated",
            message: `StimulusEvaluated fact "${fact.evaluationId}" already exists (facts are immutable).`,
          }));
        }
        facts.push(fact.metadata === undefined ? fact : { ...fact, metadata: jsonCopy(fact.metadata) });
        return fact;
      }),

    listStimulusEvaluations: (filter) =>
      Effect.sync(() => {
        if (filter?.limit !== undefined && filter.limit <= 0) return [];
        const outcomes =
          filter?.outcome === undefined ? undefined : typeof filter.outcome === "string" ? [filter.outcome] : filter.outcome;
        if (outcomes !== undefined && outcomes.length === 0) return [];
        const matched = facts
          .map((f, index) => ({ f, index }))
          .filter(
            ({ f }) =>
              (filter?.ruleId === undefined || f.ruleId === filter.ruleId) &&
              (filter?.entityKey === undefined || f.entityKey === filter.entityKey) &&
              (filter?.workItemId === undefined || f.workItemId === filter.workItemId) &&
              (filter?.runId === undefined || f.runId === filter.runId) &&
              (filter?.since === undefined || f.timestamp >= filter.since) &&
              (filter?.until === undefined || f.timestamp <= filter.until) &&
              (outcomes === undefined || outcomes.includes(f.outcome)),
          )
          .sort((a, b) => a.f.timestamp - b.f.timestamp || a.index - b.index)
          .map(({ f }) => (f.metadata === undefined ? { ...f } : { ...f, metadata: jsonCopy(f.metadata) }));
        return filter?.limit !== undefined ? matched.slice(0, Math.floor(filter.limit)) : matched;
      }),
  };
}
