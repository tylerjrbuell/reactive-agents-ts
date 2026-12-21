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
  deleteBotWorker,
  listBotWorkers,
  resumeBotWorker,
  spawnBotWorker,
  stopBotWorker,
  type SpawnBotWorkerInput,
} from "../services/bot-workers.js";
import { getGatewayAgent } from "../db/queries.js";

/** Create the `/api/autonomics` Elysia router. */
export const autonomicsRouter = (
  db: AutonomicsDb,
  gateway: AutonomicsGateway,
  inboxOpts: BotInboxOptions = {},
  onHomeSessionSynced?: (sessionId: string, config: Record<string, unknown>) => Promise<void>,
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
    .get("/:id/workers", ({ params, set }) => {
      const res = listBotWorkers(db, params.id);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      return { botId: res.botId, workers: res.workers };
    })
    .post("/:id/workers", ({ params, body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const res = spawnBotWorker(db, params.id, body as SpawnBotWorkerInput);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      set.status = 201;
      emitResourceChanged("bot-workers", "spawn", params.id);
      emitResourceChanged("autonomics", "update", params.id);
      return { worker: res.worker };
    })
    .post("/:id/workers/:workerId/stop", ({ params, set }) => {
      const res = stopBotWorker(db, params.id, params.workerId);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      emitResourceChanged("bot-workers", "stop", params.id);
      emitResourceChanged("autonomics", "update", params.id);
      return { worker: res.worker };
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
    .delete("/:id/workers/:workerId", ({ params, set }) => {
      const res = deleteBotWorker(db, params.id, params.workerId);
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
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
