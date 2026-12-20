/**
 * HTTP routes for the Cortex Bot Inbox projection (Train 4 Slice 5 + UX Slice 3).
 *
 * - `GET /api/bot-inbox`: projects `WorkItem`, `DecisionGate`, and `StimulusEvaluated`
 *   facts directly from discovered C1 RunLedger `runs.db` files.
 *   Optional query params: `agentId`, `status`, `gateStatus`, `outcome`, `limit`.
 * - `GET /api/bot-inbox/work-items/:workItemId`: returns a single `WorkItem` with its
 *   append-only `WorkItemTransition` history, linked `DecisionGate`s, and `StimulusEvaluated`s.
 * - `POST /api/bot-inbox/gates/:gateId/answer`: single narrow write endpoint that answers
 *   a C1 `DecisionGate` via `RunStoreService.answerDecisionGate` with optional
 *   `expectedVersion` optimistic concurrency.
 * - `POST /api/bot-inbox/triggers/simulate`: read-only zero-token dry-run calling
 *   `simulateTriggerRule` over recorded C1 `StimulusEvaluated` facts.
 */
import { Elysia } from "elysia";
import { Effect } from "effect";
import {
  DECISION_GATE_STATUSES,
  STIMULUS_OUTCOMES,
  WORK_ITEM_STATUSES,
  type DecisionGateApprovalChoice,
} from "@reactive-agents/runtime";
import {
  clampInboxLimit,
  getBotInboxWorkItemDetail,
  isDecisionGateStatus,
  isStimulusOutcome,
  isWorkItemStatus,
  projectBotInbox,
  type BotInboxOptions,
  type BotInboxQuery,
} from "../services/bot-inbox.js";
import {
  answerBotInboxGate,
  type AnswerBotInboxGateInput,
} from "../services/bot-inbox-answer.js";
import {
  simulateBotInboxTriggers,
  type SimulateBotInboxTriggersInput,
} from "../services/bot-inbox-simulate.js";
import { emitResourceChanged } from "../services/resource-events.js";

/** Create the strictly read-only `/api/bot-inbox` Elysia router. */
export const botInboxRouter = (opts: BotInboxOptions = {}) =>
  new Elysia({ prefix: "/api/bot-inbox" })
    .get("/", async ({ query, set }) => {
      const q = query as Readonly<Record<string, string | undefined>>;
      const rawStatus = q.status?.trim();
      if (rawStatus && !isWorkItemStatus(rawStatus)) {
        set.status = 400;
        return { error: `Invalid status "${rawStatus}". Expected one of: ${WORK_ITEM_STATUSES.join(", ")}` };
      }
      const rawGateStatus = q.gateStatus?.trim();
      if (rawGateStatus && !isDecisionGateStatus(rawGateStatus)) {
        set.status = 400;
        return {
          error: `Invalid gateStatus "${rawGateStatus}". Expected one of: ${DECISION_GATE_STATUSES.join(", ")}`,
        };
      }
      const rawOutcome = q.outcome?.trim();
      if (rawOutcome && !isStimulusOutcome(rawOutcome)) {
        set.status = 400;
        return { error: `Invalid outcome "${rawOutcome}". Expected one of: ${STIMULUS_OUTCOMES.join(", ")}` };
      }

      const inboxQuery: BotInboxQuery = {
        ...(q.agentId?.trim() ? { agentId: q.agentId.trim() } : {}),
        ...(rawStatus && isWorkItemStatus(rawStatus) ? { status: rawStatus } : {}),
        ...(rawGateStatus && isDecisionGateStatus(rawGateStatus) ? { gateStatus: rawGateStatus } : {}),
        ...(rawOutcome && isStimulusOutcome(rawOutcome) ? { outcome: rawOutcome } : {}),
        ...(q.limit !== undefined ? { limit: clampInboxLimit(q.limit) } : {}),
      };

      return Effect.runPromise(projectBotInbox(opts, inboxQuery));
    })
    .get("/work-items/:workItemId", async ({ params, set }) => {
      const detail = await Effect.runPromise(getBotInboxWorkItemDetail(params.workItemId, opts));
      if (!detail) {
        set.status = 404;
        return { error: "Work item not found" };
      }
      return detail;
    })
    .post("/gates/:gateId/answer", async ({ params, body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const raw = body as Readonly<Record<string, unknown>>;
      if (raw.note !== undefined && typeof raw.note !== "string") {
        set.status = 400;
        return { error: "Invalid note. Expected a string.", code: "invalid-note" };
      }
      if (raw.decidedBy !== undefined && typeof raw.decidedBy !== "string") {
        set.status = 400;
        return { error: "Invalid decidedBy. Expected a string.", code: "invalid-decided-by" };
      }
      if (
        raw.expectedVersion !== undefined &&
        (typeof raw.expectedVersion !== "number" ||
          !Number.isInteger(raw.expectedVersion) ||
          raw.expectedVersion < 1)
      ) {
        set.status = 400;
        return { error: "Invalid expectedVersion. Expected a positive integer.", code: "invalid-expected-version" };
      }
      if (raw.decision !== undefined && raw.decision !== "approved" && raw.decision !== "denied") {
        set.status = 400;
        return { error: 'Invalid decision. Expected "approved" or "denied".', code: "invalid-decision" };
      }

      const input: AnswerBotInboxGateInput = {
        ...(raw.decision !== undefined ? { decision: raw.decision as DecisionGateApprovalChoice } : {}),
        ...(raw.answer !== undefined ? { answer: raw.answer } : {}),
        ...(raw.expectedVersion !== undefined ? { expectedVersion: raw.expectedVersion } : {}),
        ...(raw.note !== undefined ? { note: raw.note } : {}),
        ...(raw.decidedBy !== undefined ? { decidedBy: raw.decidedBy } : {}),
      };

      const result = await Effect.runPromise(answerBotInboxGate(params.gateId, input, opts));
      if (!result.ok) {
        set.status = result.status;
        return {
          error: result.error,
          code: result.code,
          ...(result.gate !== undefined ? { gate: result.gate } : {}),
          ...(result.expectedVersion !== undefined ? { expectedVersion: result.expectedVersion } : {}),
          ...(result.actualVersion !== undefined ? { actualVersion: result.actualVersion } : {}),
        };
      }
      emitResourceChanged("inbox", "answer", result.gate.gateId);
      return {
        gate: result.gate,
        idempotent: result.idempotent,
        ...(result.workItemVersion !== undefined ? { workItemVersion: result.workItemVersion } : {}),
      };
    })
    .post("/triggers/simulate", async ({ body, set }) => {
      if (body !== undefined && (typeof body !== "object" || body === null || Array.isArray(body))) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const raw = (body ?? {}) as Readonly<Record<string, unknown>>;
      if (raw.ruleId !== undefined && typeof raw.ruleId !== "string") {
        set.status = 400;
        return { error: "Invalid ruleId. Expected a string.", code: "invalid-rule-id" };
      }
      if (
        raw.since !== undefined &&
        (typeof raw.since !== "number" || !Number.isFinite(raw.since) || raw.since < 0)
      ) {
        set.status = 400;
        return { error: "Invalid since. Expected a non-negative timestamp in ms.", code: "invalid-since" };
      }
      if (
        raw.maxSamples !== undefined &&
        (typeof raw.maxSamples !== "number" || !Number.isInteger(raw.maxSamples) || raw.maxSamples < 1)
      ) {
        set.status = 400;
        return { error: "Invalid maxSamples. Expected a positive integer.", code: "invalid-max-samples" };
      }

      const input: SimulateBotInboxTriggersInput = {
        ...(raw.ruleId !== undefined && raw.ruleId.trim() !== "" ? { ruleId: raw.ruleId.trim() } : {}),
        ...(raw.since !== undefined ? { since: raw.since } : {}),
        ...(raw.maxSamples !== undefined ? { maxSamples: raw.maxSamples } : {}),
      };

      return Effect.runPromise(simulateBotInboxTriggers(input, opts));
    });
