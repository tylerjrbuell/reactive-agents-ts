/**
 * Strictly read-only HTTP routes for the Cortex Bot Inbox projection (Train 4 Slice 5).
 *
 * - `GET /api/bot-inbox`: projects `WorkItem`, `DecisionGate`, and `StimulusEvaluated`
 *   facts directly from discovered C1 RunLedger `runs.db` files.
 *   Optional query params: `agentId`, `status`, `gateStatus`, `outcome`, `limit`.
 * - `GET /api/bot-inbox/work-items/:workItemId`: returns a single `WorkItem` with its
 *   append-only `WorkItemTransition` history, linked `DecisionGate`s, and `StimulusEvaluated`s.
 *
 * No mutation endpoints (POST/PUT/PATCH/DELETE) exist on this router by design.
 */
import { Elysia } from "elysia";
import { Effect } from "effect";
import {
  DECISION_GATE_STATUSES,
  STIMULUS_OUTCOMES,
  WORK_ITEM_STATUSES,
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
    });
