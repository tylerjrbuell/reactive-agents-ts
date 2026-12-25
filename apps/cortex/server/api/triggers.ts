/**
 * HTTP routes for Cortex Triggers & Event Rules Engine (`/api/triggers`).
 * Delegates 100% to the single shared `services/triggers.ts` Effect-TS service
 * and emits `cortex.resource.changed` (`resource: "autonomics"`) on every mutation.
 */
import { Elysia } from "elysia";
import { Effect } from "effect";
import type { AutonomicsDb } from "../services/autonomics.js";
import type { BotInboxOptions } from "../services/bot-inbox.js";
import type { HandleStimulusResult } from "../services/reflex-delivery.js";
import { emitResourceChanged } from "../services/resource-events.js";
import type { TriggerRecord } from "../services/triggers-eval.js";
import {
  EVENT_CATALOG,
  createTrigger,
  deleteTrigger,
  getTrigger,
  listTriggerFirings,
  listTriggers,
  rotateWebhookSecret,
  simulateTrigger,
  toggleTrigger,
  updateTrigger,
} from "../services/triggers.js";
import { HttpDeltaPoller } from "../services/stimulus/http-delta-poller.js";
import { McpToolDeltaPoller, type McpToolInvoker } from "../services/stimulus/mcp-tool-delta-poller.js";
import { TRIGGER_PRESETS } from "../services/stimulus/presets.js";
import { handleWebhookIngress } from "../services/stimulus/webhook-ingress.js";
import { markLegacyWebhooksUnsigned } from "../services/stimulus/webhook-secret.js";
import { scrubStimulusOutput, type FetchFn, type SecretResolver, type Stimulus } from "../services/stimulus/types.js";

export interface TriggersRouterIngressOptions {
  readonly secretResolver?: SecretResolver | undefined;
  readonly fetchFn?: FetchFn | undefined;
  readonly invokeMcpTool?: McpToolInvoker | undefined;
  readonly onStimulus?: ((stimulus: Stimulus) => void) | undefined;
  readonly onTriggersChanged?: (() => void) | undefined;
  readonly runTrigger?:
    | ((trigger: TriggerRecord, payload: Readonly<Record<string, unknown>>) => Promise<HandleStimulusResult>)
    | undefined;
}

/**
 * Normalize clean Reflex payload aliases (`title` -> `name`, `prompt` -> `promptTemplate`,
 * top-level `runContext` / `modelOverride` / `delivery` -> `config.*`, `guardrails` -> `flowControl.*`)
 * so `/api/reflexes` and `/api/triggers` share one single source of truth without breaking existing callers.
 */
export function normalizeReflexMutationBody(raw: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...raw };
  if (typeof next.name !== "string" && typeof next.title === "string") {
    next.name = next.title;
  }
  if (typeof next.promptTemplate !== "string" && typeof next.prompt === "string") {
    next.promptTemplate = next.prompt;
  }
  const hasTopConfigFields =
    next.runContext !== undefined || next.modelOverride !== undefined || next.delivery !== undefined;
  if (hasTopConfigFields) {
    const baseConfig =
      typeof next.config === "object" && next.config !== null && !Array.isArray(next.config)
        ? { ...(next.config as Record<string, unknown>) }
        : {};
    if (next.runContext !== undefined && baseConfig.runContext === undefined) {
      baseConfig.runContext = next.runContext;
    }
    if (next.modelOverride !== undefined && baseConfig.modelOverride === undefined) {
      baseConfig.modelOverride = next.modelOverride;
    }
    if (next.delivery !== undefined && baseConfig.delivery === undefined) {
      baseConfig.delivery = next.delivery;
    }
    next.config = baseConfig;
  }
  if (typeof next.guardrails === "object" && next.guardrails !== null && !Array.isArray(next.guardrails)) {
    const baseFc =
      typeof next.flowControl === "object" && next.flowControl !== null && !Array.isArray(next.flowControl)
        ? { ...(next.flowControl as Record<string, unknown>) }
        : {};
    next.flowControl = { ...(next.guardrails as Record<string, unknown>), ...baseFc };
  }
  delete next.title;
  delete next.prompt;
  delete next.runContext;
  delete next.modelOverride;
  delete next.delivery;
  delete next.guardrails;
  return next;
}

/** Shared route builder mounted at both `/api/triggers` and `/api/reflexes`. */
export const createStimulusRouter = <const P extends "/api/triggers" | "/api/reflexes">(
  prefix: P,
  db: AutonomicsDb,
  inboxOpts: BotInboxOptions = {},
  ingressOpts: TriggersRouterIngressOptions = {},
) => {
  const includeReflexKeys = prefix === "/api/reflexes";
  // Server start: rows from before signing was required become a visible explicit opt-in (idempotent).
  markLegacyWebhooksUnsigned(db);
  /** Mutation response; `signingSecret` is present only on the call that minted it (shown once). */
  const mutationBody = (trigger: TriggerRecord, signingSecret: string | undefined) => ({
    ...(includeReflexKeys ? { reflex: trigger, trigger } : { trigger }),
    ...(signingSecret ? { signingSecret } : {}),
  });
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

  return new Elysia({ prefix })
    .get("/", async ({ query }) => {
      const q = query as Readonly<Record<string, string | undefined>>;
      const autonomicId = q.autonomicId?.trim() || undefined;
      const triggers = await Effect.runPromise(
        listTriggers(db, autonomicId ? { autonomicId } : {}),
      );
      return includeReflexKeys
        ? { reflexes: triggers, triggers, catalog: EVENT_CATALOG, presets: TRIGGER_PRESETS }
        : { triggers, catalog: EVENT_CATALOG, presets: TRIGGER_PRESETS };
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
    .post("/:id/run", async ({ params, body, set }) => {
      const trigger = await Effect.runPromise(getTrigger(db, params.id));
      if (!trigger) {
        set.status = 404;
        return { error: `Trigger "${params.id}" not found.`, code: "not-found" };
      }
      if (!ingressOpts.runTrigger) {
        set.status = 503;
        return { error: "Reflex supervisor is not attached.", code: "supervisor-unavailable" };
      }
      const rawBody =
        typeof body === "object" && body !== null && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {};
      const payload =
        typeof rawBody.payload === "object" && rawBody.payload !== null && !Array.isArray(rawBody.payload)
          ? (rawBody.payload as Record<string, unknown>)
          : {};
      const res = await ingressOpts.runTrigger(trigger, payload);
      return scrubStimulusOutput({
        ok: true,
        firingId: res.firingId,
        outcome: res.outcome,
        fired: res.fired,
        reason: res.reason,
        runId: res.runId,
        simulated: 0,
      });
    })
    .get("/:id", async ({ params, set }) => {
      const trigger = await Effect.runPromise(getTrigger(db, params.id));
      if (!trigger) {
        set.status = 404;
        return { error: `Trigger "${params.id}" not found.`, code: "not-found" };
      }
      return includeReflexKeys ? { reflex: trigger, trigger } : { trigger };
    })
    .post("/", async ({ body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const normalized = normalizeReflexMutationBody(body as Record<string, unknown>);
      const res = await Effect.runPromise(createTrigger(db, normalized));
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      set.status = 201;
      emitResourceChanged("autonomics", "trigger-create", res.trigger.id);
      ingressOpts.onTriggersChanged?.();
      return mutationBody(res.trigger, res.signingSecret);
    })
    .patch("/:id", async ({ params, body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        set.status = 400;
        return { error: "Request body must be a JSON object.", code: "invalid-body" };
      }
      const normalized = normalizeReflexMutationBody(body as Record<string, unknown>);
      const res = await Effect.runPromise(updateTrigger(db, params.id, normalized));
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      emitResourceChanged("autonomics", "trigger-update", res.trigger.id);
      ingressOpts.onTriggersChanged?.();
      return mutationBody(res.trigger, res.signingSecret);
    })
    .post("/:id/webhook-secret", async ({ params, set }) => {
      const res = await Effect.runPromise(rotateWebhookSecret(db, params.id));
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      emitResourceChanged("autonomics", "trigger-update", res.trigger.id);
      ingressOpts.onTriggersChanged?.();
      return mutationBody(res.trigger, res.signingSecret);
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
      ingressOpts.onTriggersChanged?.();
      return includeReflexKeys ? { reflex: res.trigger, trigger: res.trigger } : { trigger: res.trigger };
    })
    .delete("/:id", async ({ params, set }) => {
      const res = await Effect.runPromise(deleteTrigger(db, params.id));
      if (!res.ok) {
        set.status = res.status;
        return { error: res.error, code: res.code };
      }
      emitResourceChanged("autonomics", "trigger-delete", res.id);
      ingressOpts.onTriggersChanged?.();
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

/** Create the `/api/triggers` Elysia router. */
export const triggersRouter = (
  db: AutonomicsDb,
  inboxOpts: BotInboxOptions = {},
  ingressOpts: TriggersRouterIngressOptions = {},
) => createStimulusRouter("/api/triggers", db, inboxOpts, ingressOpts);
