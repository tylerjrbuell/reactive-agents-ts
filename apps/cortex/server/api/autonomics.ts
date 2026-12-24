/**
 * HTTP routes for managing Cortex Autonomics (`BotHome` manifests backed by
 * `cortex_agents`, validated via `compileBotHomePolicy`, merged with live
 * `runs.db` summaries from `projectBotInbox`).
 *
 * - `GET /api/autonomics`: list all autonomics with live `runs.db` summaries.
 * - `POST /api/autonomics`: validate and persist a new autonomic manifest.
 * - `PATCH /api/autonomics/:id`: update / enable / pause an autonomic.
 * - `DELETE /api/autonomics/:id`: stop and delete an autonomic.
 * - `POST /api/autonomics/:id/run`: trigger a manual one-shot run (`origin: "gateway"`).
 */
import { Elysia } from "elysia";
import type { BotInboxOptions } from "../services/bot-inbox.js";
import {
  createAutonomic,
  deleteAutonomic,
  listAutonomics,
  updateAutonomic,
  type AutonomicsDb,
  type AutonomicsGateway,
  type CreateAutonomicInput,
  type UpdateAutonomicInput,
} from "../services/autonomics.js";
import { emitResourceChanged } from "../services/resource-events.js";
import { projectPolicyAuditLog } from "../services/policy-audit.js";
import {
  buildBotHomeChatConfig,
  ensureBotHomeSession,
  projectBotAutonomousRuns,
} from "../services/bot-home-chat.js";
import {
  getBotTeam,
  listBotDelegationBatches,
  updateBotTeam,
  type UpdateBotTeamInput,
} from "../services/fleet-team.js";
import {
  runGovernedDelegationPlan,
  type RunDelegationPlanInput,
} from "../services/fleet-delegation-runner.js";
import {
  archiveBotWorker,
  clearCompletedBotWorkers,
  deleteBotWorker,
  listBotWorkers,
  resumeBotWorker,
  spawnBotWorker,
  stopBotWorker,
  type SpawnBotWorkerInput,
} from "../services/bot-workers.js";
import {
  continueWorkerRuntime,
  steerWorkerRuntime,
  type BotWorkerContinuityHooks,
} from "../services/bot-worker-continuity.js";
import { getBotWorkerWakeupService } from "../services/bot-worker-wakeup.js";
import type { FleetLegExecutor } from "@reactive-agents/runtime";
import { getGatewayAgent } from "../db/queries.js";
import type { RunEventSink } from "../services/structured-output-event.js";

/** Optional hooks for {@link autonomicsRouter}. */
export interface AutonomicsRouterOptions {
  /** Optional custom leg executor for `POST /api/autonomics/:id/delegate-plan` (tests/overrides). */
  readonly executeDelegationLeg?: FleetLegExecutor;
  /**
   * Ingest sink for `POST /api/autonomics/:id/delegate-plan`: live peer (child) runs store their bus
   * events and receipt through it, so delegated runs show up in Cortex like any other run. Absent in
   * tests that do not need child run events.
   */
  readonly ingest?: RunEventSink;
  /** Optional runtime hooks for `POST /api/autonomics/:id/workers/:workerId/steer` and `/continue`. */
  readonly workerContinuity?: BotWorkerContinuityHooks;
}

/** Create the `/api/autonomics` Elysia router. */
export const autonomicsRouter = (
  db: AutonomicsDb,
  gateway: AutonomicsGateway,
  inboxOpts: BotInboxOptions = {},
  onHomeSessionSynced?: (sessionId: string, config: Record<string, unknown>) => Promise<void>,
  routerOpts: AutonomicsRouterOptions = {},
) =>
  new Elysia({ prefix: "/api/autonomics" })
    .get("/", async () => listAutonomics(db, gateway, inboxOpts))
    .get("/:id/audit", ({ params, query }) => {
      const rawLimit = typeof query.limit === "string" ? Number.parseInt(query.limit, 10) : undefined;
      const limit = rawLimit !== undefined && Number.isFinite(rawLimit) ? rawLimit : 25;
      return projectPolicyAuditLog(db, { agentId: params.id, limit });
    })
    .get("/:id/home-chat", ({ params, query, set }) => {
      const ensured = ensureBotHomeSession(db, params.id);
      if (!ensured.ok) {
        set.status = ensured.status;
        return { error: ensured.error, code: ensured.code };
      }
      if (ensured.created) {
        emitResourceChanged("autonomics", "update", params.id);
      }
      const rawLimit = typeof query.limit === "string" ? Number.parseInt(query.limit, 10) : undefined;
      const limit = rawLimit !== undefined && Number.isFinite(rawLimit) ? rawLimit : 12;
      const autonomousRuns = projectBotAutonomousRuns(db, params.id, limit);
      const delegationBatches = listBotDelegationBatches(db, params.id, 6);
      return {
        botId: ensured.botId,
        homeSessionId: ensured.homeSessionId,
        created: ensured.created,
        session: ensured.session,
        autonomousRuns,
        delegationBatches,
      };
    })
    .get("/:id/team", ({ params, set }) => {
      const res = getBotTeam(db, params.id);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      return {
        botId: res.botId,
        role: res.role,
        parentPosture: res.parentPosture,
        teamConfig: res.teamConfig,
      };
    })
    .patch("/:id/team", async ({ params, body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const res = updateBotTeam(db, params.id, body as UpdateBotTeamInput);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      const updatedRow = getGatewayAgent(db, res.botId);
      if (updatedRow?.home_session_id && onHomeSessionSynced) {
        await onHomeSessionSynced(updatedRow.home_session_id, buildBotHomeChatConfig(updatedRow));
      }
      emitResourceChanged("autonomics", "update", res.botId);
      return {
        botId: res.botId,
        role: res.role,
        parentPosture: res.parentPosture,
        teamConfig: res.teamConfig,
      };
    })
    .post("/:id/delegate-plan", async ({ params, body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const raw = body as Record<string, unknown>;
      const input: RunDelegationPlanInput = {
        task: typeof raw.task === "string" ? raw.task : "",
        ...(typeof raw.pattern === "string" ? { pattern: raw.pattern as RunDelegationPlanInput["pattern"] } : {}),
        ...(Array.isArray(raw.peerAssignments)
          ? { peerAssignments: raw.peerAssignments as RunDelegationPlanInput["peerAssignments"] }
          : {}),
        ...(typeof raw.parentRunId === "string" ? { parentRunId: raw.parentRunId } : {}),
        ...(typeof raw.maxParallelLegs === "number" ? { maxParallelLegs: raw.maxParallelLegs } : {}),
        ...(typeof raw.parentBudget === "object" && raw.parentBudget !== null && !Array.isArray(raw.parentBudget)
          ? { parentBudget: raw.parentBudget as RunDelegationPlanInput["parentBudget"] }
          : {}),
        ...(routerOpts.executeDelegationLeg ? { executeLeg: routerOpts.executeDelegationLeg } : {}),
        ...(routerOpts.ingest ? { ingest: routerOpts.ingest } : {}),
      };
      const res = await runGovernedDelegationPlan(db, params.id, input);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      return {
        batchId: res.batchId,
        parentRunId: res.parentRunId,
        parentBotId: res.parentBotId,
        pattern: res.pattern,
        status: res.status,
        synthesizedSummary: res.synthesizedSummary,
        totals: res.totals,
        remainingParentBudget: res.remainingParentBudget,
        legs: res.legs,
      };
    })
    .get("/:id/workers", ({ params, set }) => {
      const res = listBotWorkers(db, params.id);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      return { botId: res.botId, workers: res.workers };
    })
    .post("/:id/workers", async ({ params, body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const input = body as SpawnBotWorkerInput;
      const res = spawnBotWorker(db, params.id, input);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      if (input.wakeParentOnDone !== false) {
        const wakeup = getBotWorkerWakeupService();
        if (wakeup) {
          await wakeup.registerWorkerWaits({
            parentBotId: params.id,
            workerId: res.worker.id,
          });
        }
      }
      set.status = 201;
      emitResourceChanged("bot-workers", "spawn", params.id);
      emitResourceChanged("autonomics", "update", params.id);
      return { worker: res.worker };
    })
    .post("/:id/workers/clear-completed", ({ params, set }) => {
      const res = clearCompletedBotWorkers(db, params.id);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      emitResourceChanged("bot-workers", "clear-completed", params.id);
      emitResourceChanged("autonomics", "update", params.id);
      return {
        botId: res.botId,
        clearedCount: res.clearedCount,
        clearedIds: res.clearedIds,
      };
    })
    .post("/:id/workers/:workerId/archive", ({ params, set }) => {
      const res = archiveBotWorker(db, params.id, params.workerId);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      emitResourceChanged("bot-workers", "archive", params.id);
      emitResourceChanged("autonomics", "update", params.id);
      return { archived: true, id: res.id, parentBotId: res.parentBotId, archivedAt: res.archivedAt };
    })
    .post("/:id/workers/:workerId/stop", async ({ params, set }) => {
      const res = stopBotWorker(db, params.id, params.workerId);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      const wakeup = getBotWorkerWakeupService();
      if (wakeup) await wakeup.cancelWorkerWaits(res.worker.id);
      emitResourceChanged("bot-workers", "stop", params.id);
      emitResourceChanged("autonomics", "update", params.id);
      return { worker: res.worker };
    })
    .post("/:id/workers/:workerId/report", async ({ params, body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const raw = body as Record<string, unknown>;
      const kind = raw.kind === "question" ? "question" : raw.kind === "failed" ? "failed" : "completed";
      const summary = typeof raw.summary === "string" ? raw.summary : "";
      const wakeup = getBotWorkerWakeupService();
      if (!wakeup) {
        set.status = 503;
        return { error: "Worker wakeup service is not initialized.", code: "wakeup-unavailable" };
      }
      const res = await wakeup.deliverWorkerWakeEvent({
        parentBotId: params.id,
        workerId: params.workerId,
        kind,
        summary,
      });
      return res;
    })
    .post("/:id/workers/:workerId/resume", ({ params, set }) => {
      const res = resumeBotWorker(db, params.id, params.workerId);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      emitResourceChanged("bot-workers", "resume", params.id);
      emitResourceChanged("autonomics", "update", params.id);
      return { worker: res.worker };
    })
    .post("/:id/workers/:workerId/steer", ({ params, body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { accepted: false as const, reason: "invalid-body", error: "Request body must be a JSON object." };
      }
      const raw = body as Record<string, unknown>;
      const text = typeof raw.text === "string" ? raw.text : typeof raw.message === "string" ? raw.message : "";
      const res = steerWorkerRuntime(db, params.id, params.workerId, text, routerOpts.workerContinuity);
      set.status = res.status;
      if (!res.ok) {
        return { accepted: false as const, reason: res.reason, error: res.error };
      }
      return {
        accepted: true as const,
        id: res.id,
        workerId: res.workerId,
        subAgentId: res.subAgentId,
        target: res.target,
      };
    })
    .post("/:id/workers/:workerId/continue", async ({ params, body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { ok: false as const, reason: "invalid-body", error: "Request body must be a JSON object." };
      }
      const raw = body as Record<string, unknown>;
      const message = typeof raw.message === "string" ? raw.message : typeof raw.text === "string" ? raw.text : "";
      const res = await continueWorkerRuntime(db, params.id, params.workerId, message, routerOpts.workerContinuity);
      set.status = res.status;
      if (!res.ok) {
        return { ok: false as const, reason: res.reason, error: res.error };
      }
      return {
        ok: true as const,
        mode: res.mode,
        resumedLive: res.resumedLive,
        ...(res.fallbackReason !== undefined ? { fallbackReason: res.fallbackReason } : {}),
        worker: res.worker,
        sessionId: res.sessionId,
        continuedFrom: res.continuedFrom,
        ...(res.childId !== undefined ? { childId: res.childId } : {}),
        ...(res.reply !== undefined ? { reply: res.reply } : {}),
        started: res.started,
      };
    })
    .delete("/:id/workers/:workerId", async ({ params, set }) => {
      const res = deleteBotWorker(db, params.id, params.workerId);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      const wakeup = getBotWorkerWakeupService();
      if (wakeup) await wakeup.cancelWorkerWaits(res.id);
      emitResourceChanged("bot-workers", "delete", params.id);
      emitResourceChanged("autonomics", "update", params.id);
      return { deleted: true, id: res.id, parentBotId: res.parentBotId };
    })
    .post("/", async ({ body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const res = await createAutonomic(db, gateway, body as CreateAutonomicInput);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      set.status = 201;
      emitResourceChanged("autonomics", "create", res.entry.id);
      return { autonomic: res.entry };
    })
    .patch("/:id", async ({ params, body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const res = await updateAutonomic(db, gateway, params.id, body as UpdateAutonomicInput);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      if (res.entry.homeSessionId && onHomeSessionSynced) {
        const updatedRow = getGatewayAgent(db, res.entry.id);
        if (updatedRow) {
          await onHomeSessionSynced(res.entry.homeSessionId, buildBotHomeChatConfig(updatedRow));
        }
      }
      if (res.entry.status === "active") {
        const wakeup = getBotWorkerWakeupService();
        if (wakeup) void wakeup.drainQueuedWakes(res.entry.id);
      }
      emitResourceChanged("autonomics", "update", res.entry.id);
      return { autonomic: res.entry };
    })
    .delete("/:id", ({ params, set }) => {
      const res = deleteAutonomic(db, gateway, params.id);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      emitResourceChanged("autonomics", "delete", res.id);
      return { deleted: true, id: res.id };
    })
    .post("/:id/run", async ({ params, body, set }) => {
      const raw = typeof body === "object" && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
      const variableValues: Record<string, string | number> = {};
      if (typeof raw.variableValues === "object" && raw.variableValues !== null && !Array.isArray(raw.variableValues)) {
        for (const [k, v] of Object.entries(raw.variableValues)) {
          if (typeof v === "string" || typeof v === "number") variableValues[k] = v;
        }
      }
      const result = await gateway.triggerNow(params.id, variableValues);
      if ("error" in result) {
        set.status = result.error.includes("not found in DB")
          ? 404
          : result.error.includes("Unresolved template variable")
            ? 400
            : 500;
        return { error: result.error };
      }
      emitResourceChanged("autonomics", "run", params.id);
      emitResourceChanged("runs", "start", result.runId);
      return { triggered: true, runId: result.runId, agentId: result.agentId };
    });
