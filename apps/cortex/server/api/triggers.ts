/**
 * HTTP routes for Cortex Triggers & Event Rules Engine (`/api/triggers`).
 * Delegates 100% to the single shared `services/triggers.ts` Effect-TS service
 * and emits `cortex.resource.changed` (`resource: "autonomics"`) on every mutation.
 */
import { Elysia } from "elysia";
import { Effect } from "effect";
import type { AutonomicsDb } from "../services/autonomics.js";
import type { BotInboxOptions } from "../services/bot-inbox.js";
import { emitResourceChanged } from "../services/resource-events.js";
import {
  EVENT_CATALOG,
  createTrigger,
  deleteTrigger,
  getTrigger,
  listTriggerFirings,
  listTriggers,
  simulateTrigger,
  toggleTrigger,
  updateTrigger,
} from "../services/triggers.js";
import { HttpDeltaPoller } from "../services/stimulus/http-delta-poller.js";
import { McpToolDeltaPoller, type McpToolInvoker } from "../services/stimulus/mcp-tool-delta-poller.js";
import { TRIGGER_PRESETS } from "../services/stimulus/presets.js";
import { handleWebhookIngress } from "../services/stimulus/webhook-ingress.js";
import { scrubStimulusOutput, type FetchFn, type SecretResolver, type Stimulus } from "../services/stimulus/types.js";

export interface TriggersRouterIngressOptions {
  readonly secretResolver?: SecretResolver | undefined;
  readonly fetchFn?: FetchFn | undefined;
  readonly invokeMcpTool?: McpToolInvoker | undefined;
  readonly onStimulus?: ((stimulus: Stimulus) => void) | undefined;
}

/** Create the `/api/triggers` Elysia router. */
export const triggersRouter = (
  db: AutonomicsDb,
  inboxOpts: BotInboxOptions = {},
  ingressOpts: TriggersRouterIngressOptions = {},
) => {
  const poller = new HttpDeltaPoller(db, {
    fetchFn: ingressOpts.fetchFn,
    secretResolver: ingressOpts.secretResolver,
    env: inboxOpts.env,
    onStimulus: ingressOpts.onStimulus,
  });
  const mcpPoller = new McpToolDeltaPoller(db, {
    invokeTool: ingressOpts.invokeMcpTool,
    onStimulus: ingressOpts.onStimulus,
  });

  return new Elysia({ prefix: "/api/triggers" })
    .get("/", async ({ query }) => {
      const q = query as Readonly<Record<string, string | undefined>>;
      const autonomicId = q.autonomicId?.trim() || undefined;
      const triggers = await Effect.runPromise(
        listTriggers(db, autonomicId ? { autonomicId } : {}),
      );
      return { triggers, catalog: EVENT_CATALOG, presets: TRIGGER_PRESETS };
    })
    .get("/catalog", () => ({ catalog: EVENT_CATALOG }))
    .get("/presets", () => ({ presets: TRIGGER_PRESETS }))
    .get("/firings", async ({ query }) => {
      const q = query as Readonly<Record<string, string | undefined>>;
      const autonomicId = q.autonomicId?.trim() || undefined;
      const triggerId = q.triggerId?.trim() || undefined;
      const limit = q.limit ? Number(q.limit) : undefined;
      const firings = await Effect.runPromise(
        listTriggerFirings(db, {
          ...(autonomicId ? { autonomicId } : {}),
          ...(triggerId ? { triggerId } : {}),
          ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
        }),
      );
      return { firings };
    })
    .post(
      "/webhook/:id",
      async ({ params, body, request, set }) => {
        const rawBody = typeof body === "string" ? body : JSON.stringify(body ?? {});
        const res = await Effect.runPromise(
          handleWebhookIngress(db, params.id, rawBody, request.headers, {
            secretResolver: ingressOpts.secretResolver,
            env: inboxOpts.env,
            onStimulus: ingressOpts.onStimulus,
          }),
        );
        set.status = res.status;
        return res.body;
      },
      { parse: "text" },
    )
    .post("/:id/poll", async ({ params, set }) => {
      const trigger = await Effect.runPromise(getTrigger(db, params.id));
      if (!trigger) {
        set.status = 404;
        return { error: `Trigger "${params.id}" not found.`, code: "not-found" };
      }
      if (trigger.kind === "mcp_poll") {
        const pollRes = await Effect.runPromise(mcpPoller.pollOnce(trigger));
        if (!pollRes.ok) {
          set.status = pollRes.circuitOpen ? 429 : 502;
        }
        return scrubStimulusOutput({
          ok: pollRes.ok,
          transport: "mcp_poll",
          notModified: pollRes.notModified,
          circuitOpen: pollRes.circuitOpen,
          matchedCount: pollRes.stimuli.length,
          coalescedPending: pollRes.coalescedPending,
          cursor: pollRes.cursor,
          snapshotHash: pollRes.snapshotHash,
          tokensUsed: 0,
          ...(pollRes.error ? { error: pollRes.error } : {}),
        });
      }
      if (trigger.kind === "delta_poll") {
        const pollRes = await Effect.runPromise(poller.pollOnce(trigger));
        if (!pollRes.ok) {
          set.status = pollRes.status >= 400 ? pollRes.status : 502;
        }
        return scrubStimulusOutput({
          ok: pollRes.ok,
          transport: "delta_poll",
          status: pollRes.status,
          notModified: pollRes.notModified,
          matchedCount: pollRes.stimuli.length,
          cursor: pollRes.cursor,
          etag: pollRes.etag,
          tokensUsed: 0,
          ...(pollRes.error ? { error: pollRes.error } : {}),
        });
      }
      const sim = await Effect.runPromise(
        simulateTrigger(db, { triggerId: params.id }, inboxOpts),
      );
      if (!sim.ok) {
        set.status = sim.status;
        return { error: sim.error, code: sim.code };
      }
      return scrubStimulusOutput({
        ok: true,
        transport: trigger.kind,
        notModified: !sim.result.matched,
        matchedCount: sim.result.matched ? 1 : 0,
        outcome: sim.result.outcome,
        reason: sim.result.reason,
        tokensUsed: 0,
      });
    })
    .post("/:id/test-fire", async ({ params, body, set }) => {
      const trigger = await Effect.runPromise(getTrigger(db, params.id));
      if (!trigger) {
        set.status = 404;
        return { error: `Trigger "${params.id}" not found.`, code: "not-found" };
      }
      if (trigger.kind === "mcp_poll") {
        const pollRes = await Effect.runPromise(mcpPoller.pollOnce(trigger, { dryRun: true }));
        if (!pollRes.ok) {
          set.status = 502;
        }
        return scrubStimulusOutput({
          ok: pollRes.ok,
          transport: "mcp_poll",
          dryRun: true,
          readOnly: true,
          notModified: pollRes.notModified,
          matchedCount: pollRes.stimuli.length,
          cursor: pollRes.cursor,
          snapshotHash: pollRes.snapshotHash,
          stimuli: pollRes.stimuli,
          tokensUsed: 0,
          ...(pollRes.error ? { error: pollRes.error } : {}),
        });
      }
      const sampleBody =
        typeof body === "object" && body !== null && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {};
      const sim = await Effect.runPromise(
        simulateTrigger(
          db,
          { triggerId: params.id, ...(sampleBody.sampleEvent ? { sampleEvent: sampleBody.sampleEvent } : {}) },
          inboxOpts,
        ),
      );
      if (!sim.ok) {
        set.status = sim.status;
        return { error: sim.error, code: sim.code };
      }
      return scrubStimulusOutput({
        ok: true,
        transport: trigger.kind,
        dryRun: true,
        readOnly: true,
        notModified: !sim.result.matched,
        matchedCount: sim.result.matched ? 1 : 0,
        outcome: sim.result.outcome,
        reason: sim.result.reason,
        renderedPrompt: sim.result.renderedPrompt,
        tokensUsed: 0,
      });
    })
    .get("/:id", async ({ params, set }) => {
      const trigger = await Effect.runPromise(getTrigger(db, params.id));
      if (!trigger) {
        set.status = 404;
        return { error: `Trigger "${params.id}" not found.`, code: "not-found" };
      }
      return { trigger };
    })
    .post("/", async ({ body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const res = await Effect.runPromise(createTrigger(db, body));
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      set.status = 201;
      emitResourceChanged("autonomics", "trigger-create", res.trigger.id);
      return { trigger: res.trigger };
    })
    .patch("/:id", async ({ params, body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const res = await Effect.runPromise(updateTrigger(db, params.id, body));
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      emitResourceChanged("autonomics", "trigger-update", res.trigger.id);
      return { trigger: res.trigger };
    })
    .post("/:id/toggle", async ({ params, body, set }) => {
      const raw = typeof body === "object" && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
      if (typeof raw.enabled !== "boolean") {
        set.status = 400;
        return { error: 'Field "enabled" must be a boolean.', code: "invalid-enabled" };
      }
      const res = await Effect.runPromise(toggleTrigger(db, params.id, raw.enabled));
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      emitResourceChanged("autonomics", "trigger-toggle", res.trigger.id);
      return { trigger: res.trigger };
    })
    .delete("/:id", async ({ params, set }) => {
      const res = await Effect.runPromise(deleteTrigger(db, params.id));
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      emitResourceChanged("autonomics", "trigger-delete", res.id);
      return { deleted: true, id: res.id, autonomicId: res.autonomicId };
    })
    .post("/simulate", async ({ body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const res = await Effect.runPromise(simulateTrigger(db, body, inboxOpts));
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      return res.result;
    });
};
