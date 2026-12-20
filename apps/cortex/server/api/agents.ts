import { Elysia, t } from "elysia";
import type { Database } from "bun:sqlite";
import {
  getGatewayAgents,
  getGatewayAgent,
  createGatewayAgent,
  updateGatewayAgent,
  deleteGatewayAgent,
  getAgentStats,
} from "../db/queries.js";
import { runTotalsByAgent, shownRunTotals, type AgentRunTotals } from "../db/agent-run-totals.js";
import type { GatewayProcessManager } from "../services/gateway-process-manager.js";
import { migrateLegacyCliToolsInConfig } from "../services/legacy-cli-tools.js";
import { parseCortexChannels } from "../services/channel-config.js";
import { strategyConflictBodyOf } from "../services/strategy-conflict-guard.js";
import { installedChannelCredentials } from "../services/channel-credentials.js";
import { emitResourceChanged } from "../services/resource-events.js";

/** The `PATCH /:agentId` body: every field optional, an absent key leaves the stored value alone. */
interface AgentPatchBody {
  readonly name?: string;
  readonly config?: Record<string, unknown>;
  readonly type?: "gateway" | "ad-hoc";
  readonly status?: string;
  readonly schedule?: string | null;
}

function parseConfig(raw: string): Record<string, unknown> {
  // Saved agents may still name the removed gh-cli / git-cli / gws-cli tools.
  try { return migrateLegacyCliToolsInConfig(JSON.parse(raw) as Record<string, unknown>); }
  catch { return {}; }
}

function rowToDto(row: ReturnType<typeof getGatewayAgent>, totals?: AgentRunTotals) {
  if (!row) return null;
  const shown = shownRunTotals(row, totals);
  const normalizedType: "gateway" | "ad-hoc" =
    row.agent_type === "ad-hoc" || row.agent_id.startsWith("agent-")
      ? "ad-hoc"
      : "gateway";
  return {
    agentId:   row.agent_id,
    name:      row.name,
    config:    parseConfig(row.config),
    type:      normalizedType,
    status:    row.status,
    runCount:  shown.runCount,
    lastRunAt: shown.lastRunAt,
    schedule:  row.schedule,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Agents router — full CRUD + process lifecycle via GatewayProcessManager. */
export const agentsRouter = (db: Database, gateway: GatewayProcessManager) =>
  new Elysia({ prefix: "/api/agents" })

    // ── List ───────────────────────────────────────────────────────────────
    .get("/", () => {
      const totals = runTotalsByAgent(db);
      const agents = getGatewayAgents(db).map((row) => rowToDto(row, totals.get(row.agent_id)));
      // Enrich with live process state
      const procs = new Map(gateway.listProcesses().map((p) => [p.agentId, p]));
      return agents.map((a) => {
        if (!a) return a;
        const proc = procs.get(a.agentId);
        return { ...a, processRunning: proc?.running ?? false, lastFiredAt: proc?.lastFiredAt ?? null };
      });
    })

    // ── Get single ─────────────────────────────────────────────────────────
    .get("/:agentId", ({ params, set }) => {
      const row = getGatewayAgent(db, params.agentId);
      if (!row) { set.status = 404; return { error: "Not found" }; }
      const dto = rowToDto(row, runTotalsByAgent(db).get(row.agent_id));
      const proc = gateway.listProcesses().find((p) => p.agentId === params.agentId);
      return { ...dto, processRunning: proc?.running ?? false };
    })

    // ── Create ─────────────────────────────────────────────────────────────
    .post("/", async ({ body, set }) => {
      const b = body;
      const type = (b.type === "ad-hoc" ? "ad-hoc" : "gateway") as "gateway" | "ad-hoc";
      const agentIdPrefix = type === "gateway" ? "gateway" : "agent";
      const agentId = `${agentIdPrefix}-${crypto.randomUUID().slice(0, 8)}`;
      // Code Action cannot run behind an approval gate (the gateway always builds one): refuse before saving.
      const conflict = strategyConflictBodyOf(b.config ?? {});
      if (conflict) {
        set.status = 409;
        return conflict;
      }
      try {
        const config = b.config ?? {};
        const name = b.name ?? "Unnamed Agent";
        createGatewayAgent(db, agentId, name, JSON.stringify(config), b.schedule ?? null, type);

        if (type === "gateway") {
          // Gateway agents maintain a managed process.
          gateway.startProcess(agentId, name, b.schedule ?? null, config);
        }

        if (b.runNow === true) {
          const result = await gateway.triggerNow(agentId);
          if ("error" in result) {
            set.status = 500;
            return { error: result.error, created: true, agentId };
          }
          emitResourceChanged("lab", "create", agentId);
          emitResourceChanged("runs", "start", result.runId);
          return { agentId, created: true, runId: result.runId };
        }

        emitResourceChanged("lab", "create", agentId);
        return { agentId, created: true };
      } catch (e) {
        set.status = 500;
        return { error: String(e) };
      }
    }, {
      body: t.Object({
        name:     t.String(),
        type:     t.Optional(t.Union([t.Literal("gateway"), t.Literal("ad-hoc")])),
        config:   t.Optional(t.Record(t.String(), t.Unknown())),
        schedule: t.Optional(t.Nullable(t.String())),
        runNow:   t.Optional(t.Boolean()),
        status:   t.Optional(t.String()),
      }),
    })

    // ── Update ─────────────────────────────────────────────────────────────
    .patch("/:agentId", ({ params, body, set }) => {
      const b = (body ?? {}) as AgentPatchBody;
      const conflict = b.config !== undefined ? strategyConflictBodyOf(b.config) : undefined;
      if (conflict) {
        set.status = 409;
        return conflict;
      }
      const patch: Parameters<typeof updateGatewayAgent>[2] = {};
      if (b.name !== undefined)     patch.name     = b.name;
      if (b.config !== undefined)   patch.config   = JSON.stringify(b.config);
      if (b.type !== undefined)     patch.type     = b.type;
      if (b.status !== undefined)   patch.status   = b.status;
      if ("schedule" in b)          patch.schedule = b.schedule ?? null;
      updateGatewayAgent(db, params.agentId, patch);

      const row = getGatewayAgent(db, params.agentId);
      if (row) {
        const config = parseConfig(row.config);
        if (row.status === "active" && row.agent_type === "gateway") {
          // Restart with new config/schedule for gateway processes
          gateway.startProcess(params.agentId, row.name, row.schedule, config);
        } else {
          // Ad-hoc agents and paused/stopped gateway agents should not have a running process
          gateway.stopProcess(params.agentId);
        }
      }
      emitResourceChanged("lab", "update", params.agentId);
      return { updated: true };
    })

    // ── Delete ─────────────────────────────────────────────────────────────
    .delete("/:agentId", ({ params, set }) => {
      gateway.stopProcess(params.agentId);
      // The agent's channel credentials go with it: nothing else can use or show them.
      const row = getGatewayAgent(db, params.agentId);
      const creds = installedChannelCredentials();
      if (row && creds) for (const c of parseCortexChannels(parseConfig(row.config).channels)) creds.removeAll(c.id);
      const deleted = deleteGatewayAgent(db, params.agentId);
      if (!deleted) { set.status = 404; return { error: "Not found" }; }
      gateway.agentRemoved(params.agentId);
      emitResourceChanged("lab", "delete", params.agentId);
      return { deleted: true };
    })

    // ── Trigger now (manual fire, ignores schedule) ─────────────────────────
    .post("/:agentId/trigger", async ({ params, body, set }) => {
      const b = body as { variableValues?: Record<string, string | number> } | undefined;
      const result = await gateway.triggerNow(params.agentId, b?.variableValues ?? {});
      if ("error" in result) {
        // Distinguish "not found" from unresolved-variable (client error) from "failed to start".
        set.status = result.error.includes("not found in DB")
          ? 404
          : result.error.includes("Unresolved template variable")
            ? 400
            : 500;
        return { error: result.error };
      }
      emitResourceChanged("lab", "trigger", params.agentId);
      emitResourceChanged("runs", "start", result.runId);
      return { triggered: true, runId: result.runId, agentId: result.agentId };
    }, {
      body: t.Optional(
        t.Object({
          variableValues: t.Optional(t.Record(t.String(), t.Union([t.String(), t.Number()]))),
        }),
      ),
    })
    .get("/:agentId/stats", ({ params }) => getAgentStats(db, params.agentId));
