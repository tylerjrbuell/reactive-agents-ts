/**
 * `inbox.*` Cortex operations.
 * Delegates directly to `services/bot-inbox.ts` and `services/bot-inbox-answer.ts`.
 */
import type { DecisionGateApprovalChoice } from "@reactive-agents/runtime";
import { Effect, Schema } from "effect";
import {
  clampInboxLimit,
  getBotInboxWorkItemDetail,
  isDecisionGateStatus,
  isStimulusOutcome,
  isWorkItemStatus,
  projectBotInbox,
  type BotInboxQuery,
} from "../services/bot-inbox.js";
import { answerBotInboxGate, type AnswerBotInboxGateInput } from "../services/bot-inbox-answer.js";
import {
  CortexOpError,
  UnknownRecordSchema,
  clampPositiveInt,
  defineCortexOp,
  notifyMutated,
  optNum,
  optStr,
  requireTrimmed,
  type AnyCortexOp,
} from "./types.js";

const ListInboxInput = Schema.Struct({
  agentId: optStr("Optional agent or bot ID filter."),
  status: optStr("Optional WorkItem status filter."),
  gateStatus: optStr("Optional DecisionGate status filter."),
  outcome: optStr("Optional Stimulus outcome filter."),
  limit: optNum("Max items to return (max 500)."),
});

const GetInboxItemInput = Schema.Struct({
  workItemId: Schema.String.annotations({ description: "WorkItem ID." }),
});

const AnswerInboxGateInput = Schema.Struct({
  gateId: Schema.String.annotations({ description: "DecisionGate ID." }),
  decision: Schema.optional(
    Schema.Literal("approved", "denied").annotations({ description: "Approval decision: approved or denied." }),
  ),
  answer: Schema.optional(Schema.Unknown.annotations({ description: "Optional structured or text answer." })),
  expectedVersion: optNum("Optional WorkItem optimistic concurrency version."),
  note: optStr("Optional operator note."),
  decidedBy: optStr("Optional operator identifier."),
});

/** All `inbox.*` operations. */
export const INBOX_OPS: readonly AnyCortexOp[] = [
  defineCortexOp({
    id: "inbox.list",
    mcpName: "cortex_list_inbox",
    mcpTitle: "List Bot Inbox",
    summary: "List durable WorkItems, DecisionGates, Waits, and Stimuli from the Bot Inbox.",
    effect: "read",
    input: ListInboxInput,
    output: Schema.Unknown,
    run: (deps, input) =>
      Effect.gen(function* () {
        const agentId = input.agentId?.trim() || undefined;
        const rawStatus = input.status?.trim() || undefined;
        if (rawStatus !== undefined && !isWorkItemStatus(rawStatus)) {
          return yield* Effect.fail(
            new CortexOpError({ message: `Invalid status "${rawStatus}".`, code: "invalid-status" }),
          );
        }
        const rawGateStatus = input.gateStatus?.trim() || undefined;
        if (rawGateStatus !== undefined && !isDecisionGateStatus(rawGateStatus)) {
          return yield* Effect.fail(
            new CortexOpError({
              message: `Invalid gateStatus "${rawGateStatus}".`,
              code: "invalid-gate-status",
            }),
          );
        }
        const rawOutcome = input.outcome?.trim() || undefined;
        if (rawOutcome !== undefined && !isStimulusOutcome(rawOutcome)) {
          return yield* Effect.fail(
            new CortexOpError({ message: `Invalid outcome "${rawOutcome}".`, code: "invalid-outcome" }),
          );
        }
        const query: BotInboxQuery = {
          ...(agentId ? { agentId } : {}),
          ...(rawStatus && isWorkItemStatus(rawStatus) ? { status: rawStatus } : {}),
          ...(rawGateStatus && isDecisionGateStatus(rawGateStatus) ? { gateStatus: rawGateStatus } : {}),
          ...(rawOutcome && isStimulusOutcome(rawOutcome) ? { outcome: rawOutcome } : {}),
          ...(input.limit !== undefined ? { limit: clampInboxLimit(input.limit) } : {}),
        };
        return yield* projectBotInbox(deps.inboxOpts, query);
      }),
  }),

  defineCortexOp({
    id: "inbox.get",
    mcpName: "cortex_get_inbox_work_item",
    mcpTitle: "Get Inbox Work Item",
    summary: "Get detailed history of transitions, gates, waits, and stimuli for one Bot Inbox WorkItem.",
    effect: "read",
    input: GetInboxItemInput,
    output: Schema.Unknown,
    run: (deps, input) =>
      Effect.gen(function* () {
        const workItemId = yield* requireTrimmed(input.workItemId, "workItemId");
        const detail = yield* getBotInboxWorkItemDetail(workItemId, deps.inboxOpts);
        if (!detail) {
          return yield* Effect.fail(
            new CortexOpError({ message: `Work item "${workItemId}" not found.`, code: "not-found" }),
          );
        }
        return detail;
      }),
  }),

  defineCortexOp({
    id: "inbox.answer",
    mcpName: "cortex_answer_inbox_gate",
    mcpTitle: "Answer Inbox Decision Gate",
    summary: "Answer a durable Bot Inbox DecisionGate by approving, denying, or providing an answer.",
    effect: "write",
    input: AnswerInboxGateInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const gateId = yield* requireTrimmed(input.gateId, "gateId");
        const rawDecision = input.decision;
        if (rawDecision !== undefined && rawDecision !== "approved" && rawDecision !== "denied") {
          return yield* Effect.fail(
            new CortexOpError({
              message: 'Invalid decision. Expected "approved" or "denied".',
              code: "invalid-decision",
            }),
          );
        }
        const expectedVersion = yield* clampPositiveInt(input.expectedVersion, "expectedVersion", 1_000_000);
        const payload: AnswerBotInboxGateInput = {
          ...(rawDecision !== undefined ? { decision: rawDecision as DecisionGateApprovalChoice } : {}),
          ...(input.answer !== undefined ? { answer: input.answer } : {}),
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          ...(input.note?.trim() ? { note: input.note.trim() } : {}),
          ...(input.decidedBy?.trim() ? { decidedBy: input.decidedBy.trim() } : {}),
        };
        const result = yield* answerBotInboxGate(gateId, payload, deps.inboxOpts);
        if (!result.ok) {
          return yield* Effect.fail(
            new CortexOpError({
              message: result.error,
              code: result.code,
              details: {
                ...(result.gate !== undefined ? { gate: result.gate } : {}),
                ...(result.expectedVersion !== undefined ? { expectedVersion: result.expectedVersion } : {}),
                ...(result.actualVersion !== undefined ? { actualVersion: result.actualVersion } : {}),
              },
            }),
          );
        }
        notifyMutated(deps, "inbox", "answer", result.gate.gateId);
        return {
          gate: result.gate,
          idempotent: result.idempotent,
          ...(result.workItemVersion !== undefined ? { workItemVersion: result.workItemVersion } : {}),
        };
      }),
  }),
];
