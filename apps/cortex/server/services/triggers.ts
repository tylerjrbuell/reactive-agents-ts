/**
 * Single shared backend resource for Cortex Triggers & Event Rules Engine (Phase 1).
 *
 * REST API (`/api/triggers`), Triggers UI (`TriggersPanel` / `TriggerBuilder`),
 * and Cortex Chat tools (`list_triggers`, `upsert_trigger`, `toggle_trigger`,
 * `simulate_trigger`, `delete_trigger`) all delegate to this Effect.Schema
 * contract and Effect-TS service — zero parallel logic.
 */
import * as crypto from "node:crypto";
import { Effect, Either, Schema } from "effect";
import { evaluateCommandPrecheck, parseCron } from "@reactive-agents/gateway";
import { getGatewayAgent, getGatewayAgents } from "../db/queries.js";
import type { AutonomicsDb } from "./autonomics.js";
import type { BotInboxOptions } from "./bot-inbox.js";
import { simulateBotInboxTriggers } from "./bot-inbox-simulate.js";
import { sanitizeHeadersForStorage, scrubStimulusOutput } from "./stimulus/types.js";
import {
  CreateTriggerInputSchema,
  DEFAULT_MATCHERS,
  SimulateTriggerInputSchema,
  UpdateTriggerInputSchema,
  computeNextRunAt,
  evaluateMatchers,
  isInQuietHours,
  matchEventName,
  renderTriggerPromptTemplate,
  resolveDotPath,
  validateTriggerRuleFields,
  type SimulateTriggerResult,
  type TriggerConfig,
  type TriggerFiringRecord,
  type TriggerFlowControl,
  type TriggerKind,
  type TriggerMatcherGroup,
  type TriggerMutationResult,
  type TriggerOutcome,
  type TriggerRecord,
  type TriggerServiceError,
} from "./triggers-eval.js";

export * from "./triggers-eval.js";
export {
  evaluateTriggerThroughPipeline,
  evaluateTriggerThroughPipeline as evaluateTriggerWithStimulusPipeline,
  triggerToStimulusRuleConfig,
  type EvaluateTriggerWithPipelineInput,
  type EvaluateTriggerWithPipelineResult,
} from "./cortex-bot-runtime.js";

const TRIGGER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

interface TriggerDbRow {
  readonly trigger_id: string;
  readonly autonomic_id: string;
  readonly name: string;
  readonly kind: string;
  readonly enabled: number;
  readonly config_json: string;
  readonly matchers_json: string;
  readonly flow_control_json: string;
  readonly prompt_template: string;
  readonly dedicated_session_id?: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

interface FiringDbRow {
  readonly firing_id: string;
  readonly trigger_id: string;
  readonly autonomic_id: string;
  readonly trigger_name?: string | null;
  readonly outcome: string;
  readonly reason: string;
  readonly event_name: string | null;
  readonly dedupe_key: string | null;
  readonly rendered_prompt: string | null;
  readonly run_id: string | null;
  readonly simulated: number;
  readonly created_at: number;
}

interface FiringStatsRow {
  readonly trigger_id: string;
  readonly fired_count: number;
  readonly suppressed_count: number;
  readonly last_fired_at: number | null;
  readonly last_outcome: string | null;
  readonly last_run_id: string | null;
  readonly last_cost_usd?: number | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed as T;
  } catch {
    return fallback;
  }
}

function slugifyId(seed: string): string {
  const base = seed
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_]+$/, "")
    .slice(0, 44);
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${base || "trigger"}-${suffix}`;
}

/** Materialize legacy single-trigger rows from `cortex_agents` (e.g. `crypto-bot` schedule) on first read. */
function syncLegacyTriggersIfNeeded(db: AutonomicsDb, autonomicId?: string): void {
  const agents = autonomicId
    ? (() => {
        const one = getGatewayAgent(db, autonomicId);
        return one ? [one] : [];
      })()
    : getGatewayAgents(db);

  for (const agent of agents) {
    const existing = db
      .prepare("SELECT COUNT(*) as cnt FROM cortex_triggers WHERE autonomic_id = ?")
      .get(agent.agent_id) as { cnt: number } | null;
    if (existing && existing.cnt > 0) continue;

    const cfg = parseJsonSafe<Record<string, unknown>>(agent.config, {});
    const autonomicBlock = isRecord(cfg.autonomic) ? cfg.autonomic : null;
    const legacyTrigger = autonomicBlock && isRecord(autonomicBlock.trigger) ? autonomicBlock.trigger : null;
    const rawMode = typeof legacyTrigger?.mode === "string" ? legacyTrigger.mode : undefined;
    const rawSchedule =
      (typeof legacyTrigger?.schedule === "string" && legacyTrigger.schedule.trim()) ||
      (agent.schedule?.trim() ?? "");
    const rawEvent = typeof legacyTrigger?.event === "string" ? legacyTrigger.event.trim() : "";
    if (!autonomicBlock && !rawSchedule) continue;

    let kind: TriggerKind = "manual";
    let config: TriggerConfig = {};
    let name = "Manual run";

    if (rawMode === "event" && rawEvent) {
      kind = "event";
      config = {
        eventName: rawEvent,
        ...(typeof legacyTrigger?.ruleId === "string" ? { ruleId: legacyTrigger.ruleId } : {}),
      };
      name = `On ${rawEvent}`;
    } else if (rawSchedule && parseCron(rawSchedule)) {
      kind = "schedule";
      config = { cron: rawSchedule };
      name = "Primary schedule";
    } else {
      continue;
    }

    const now = agent.updated_at || Date.now();
    const promptTemplate = typeof cfg.prompt === "string" ? cfg.prompt : "";
    const triggerId = `${agent.agent_id}-primary`;
    db.prepare(
      `INSERT OR IGNORE INTO cortex_triggers
       (trigger_id, autonomic_id, name, kind, enabled, config_json, matchers_json, flow_control_json, prompt_template, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      triggerId,
      agent.agent_id,
      name,
      kind,
      agent.status === "paused" ? 0 : 1,
      JSON.stringify(config),
      JSON.stringify(DEFAULT_MATCHERS),
      JSON.stringify({}),
      promptTemplate,
      agent.created_at || now,
      now,
    );
  }
}

function sanitizeConfigForRead(config: TriggerConfig): TriggerConfig {
  if (!config.deltaPoll?.headers) return scrubStimulusOutput(config);
  const cleanHeaders = sanitizeHeadersForStorage(config.deltaPoll.headers);
  const { headers: _drop, ...restDelta } = config.deltaPoll;
  return scrubStimulusOutput({
    ...config,
    deltaPoll: cleanHeaders ? { ...restDelta, headers: cleanHeaders } : restDelta,
  });
}

function hydrateTriggerRow(row: TriggerDbRow, stats?: FiringStatsRow): TriggerRecord {
  const rawConfig = parseJsonSafe<TriggerConfig>(row.config_json, {});
  const config = sanitizeConfigForRead(rawConfig);
  const kind = row.kind as TriggerKind;
  const enabled = row.enabled === 1;
  const lastFiredAt = stats?.last_fired_at ?? null;
  const lastOutcome = (stats?.last_outcome as TriggerOutcome | null) ?? null;
  return {
    id: row.trigger_id,
    autonomicId: row.autonomic_id,
    name: row.name,
    kind,
    enabled,
    config,
    matchers: parseJsonSafe<TriggerMatcherGroup>(row.matchers_json, DEFAULT_MATCHERS),
    flowControl: parseJsonSafe<TriggerFlowControl>(row.flow_control_json, {}),
    promptTemplate: row.prompt_template,
    firedCount: stats?.fired_count ?? 0,
    suppressedCount: stats?.suppressed_count ?? 0,
    lastFiredAt,
    lastOutcome,
    nextRunAt: computeNextRunAt(kind, enabled, config, lastFiredAt),
    lastVerdict: lastOutcome,
    lastCostUsd: typeof stats?.last_cost_usd === "number" && Number.isFinite(stats.last_cost_usd) ? stats.last_cost_usd : null,
    dedicatedSessionId: row.dedicated_session_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function loadStatsMap(db: AutonomicsDb, autonomicId?: string): Map<string, FiringStatsRow> {
  const sql = autonomicId
    ? `SELECT trigger_id,
         SUM(CASE WHEN outcome = 'matched' THEN 1 ELSE 0 END) as fired_count,
         SUM(CASE WHEN outcome != 'matched' THEN 1 ELSE 0 END) as suppressed_count,
         MAX(created_at) as last_fired_at,
         (SELECT outcome FROM cortex_trigger_firings f2 WHERE f2.trigger_id = f1.trigger_id ORDER BY created_at DESC LIMIT 1) as last_outcome,
         (SELECT run_id FROM cortex_trigger_firings f3 WHERE f3.trigger_id = f1.trigger_id AND f3.run_id IS NOT NULL ORDER BY created_at DESC LIMIT 1) as last_run_id
       FROM cortex_trigger_firings f1
       WHERE autonomic_id = ? AND simulated = 0
       GROUP BY trigger_id`
    : `SELECT trigger_id,
         SUM(CASE WHEN outcome = 'matched' THEN 1 ELSE 0 END) as fired_count,
         SUM(CASE WHEN outcome != 'matched' THEN 1 ELSE 0 END) as suppressed_count,
         MAX(created_at) as last_fired_at,
         (SELECT outcome FROM cortex_trigger_firings f2 WHERE f2.trigger_id = f1.trigger_id ORDER BY created_at DESC LIMIT 1) as last_outcome,
         (SELECT run_id FROM cortex_trigger_firings f3 WHERE f3.trigger_id = f1.trigger_id AND f3.run_id IS NOT NULL ORDER BY created_at DESC LIMIT 1) as last_run_id
       FROM cortex_trigger_firings f1
       WHERE simulated = 0
       GROUP BY trigger_id`;
  const rows = (autonomicId ? db.prepare(sql).all(autonomicId) : db.prepare(sql).all()) as FiringStatsRow[];
  const out = new Map<string, FiringStatsRow>();
  for (const r of rows) {
    let lastCostUsd: number | null = null;
    if (r.last_run_id) {
      try {
        const runRow = db
          .prepare("SELECT cost_usd FROM cortex_runs WHERE run_id = ?")
          .get(r.last_run_id) as { cost_usd: number | null } | null;
        if (runRow && typeof runRow.cost_usd === "number" && Number.isFinite(runRow.cost_usd)) {
          lastCostUsd = runRow.cost_usd;
        }
      } catch {
        lastCostUsd = null;
      }
    }
    out.set(r.trigger_id, { ...r, last_cost_usd: lastCostUsd });
  }
  return out;
}

/** List triggers (optionally scoped to one autonomic), with firing stats and legacy backfill. */
export const listTriggers = (
  db: AutonomicsDb,
  filter: { readonly autonomicId?: string } = {},
): Effect.Effect<readonly TriggerRecord[], never> =>
  Effect.sync(() => {
    syncLegacyTriggersIfNeeded(db, filter.autonomicId);
    const stats = loadStatsMap(db, filter.autonomicId);
    const rows = (
      filter.autonomicId
        ? db.prepare("SELECT * FROM cortex_triggers WHERE autonomic_id = ? ORDER BY created_at ASC").all(filter.autonomicId)
        : db.prepare("SELECT * FROM cortex_triggers ORDER BY autonomic_id ASC, created_at ASC").all()
    ) as TriggerDbRow[];
    return rows.map((r) => hydrateTriggerRow(r, stats.get(r.trigger_id)));
  });

/** Fetch a single trigger by id. */
export const getTrigger = (
  db: AutonomicsDb,
  triggerId: string,
): Effect.Effect<TriggerRecord | null, never> =>
  Effect.sync(() => {
    const row = db.prepare("SELECT * FROM cortex_triggers WHERE trigger_id = ?").get(triggerId) as TriggerDbRow | null;
    if (!row) return null;
    const stats = loadStatsMap(db, row.autonomic_id);
    return hydrateTriggerRow(row, stats.get(row.trigger_id));
  });

/** Create a new trigger validated by `CreateTriggerInputSchema`. */
export const createTrigger = (
  db: AutonomicsDb,
  rawInput: unknown,
): Effect.Effect<TriggerMutationResult, never> =>
  Effect.sync(() => {
    const decoded = Schema.decodeUnknownEither(CreateTriggerInputSchema)(rawInput);
    if (Either.isLeft(decoded)) {
      return { ok: false, status: 400, code: "invalid-schema", error: `Invalid trigger input: ${String(decoded.left)}` };
    }
    const input = decoded.right;
    const autonomicId = input.autonomicId.trim();
    if (!getGatewayAgent(db, autonomicId)) {
      return { ok: false, status: 404, code: "autonomic-not-found", error: `Autonomic "${autonomicId}" not found.` };
    }
    const name = input.name.trim();
    if (!name) {
      return { ok: false, status: 400, code: "invalid-name", error: 'Field "name" must be non-empty.' };
    }
    const id = input.id?.trim() || slugifyId(`${autonomicId}-${name}`);
    if (!TRIGGER_ID_RE.test(id)) {
      return { ok: false, status: 400, code: "invalid-id", error: "Trigger id must be 1–64 lowercase letters, digits, hyphens, or underscores." };
    }
    if (db.prepare("SELECT 1 FROM cortex_triggers WHERE trigger_id = ?").get(id)) {
      return { ok: false, status: 409, code: "already-exists", error: `Trigger "${id}" already exists.` };
    }

    const validated = validateTriggerRuleFields(input.kind, input.config ?? {}, input.flowControl ?? {}, id);
    if (!validated.ok) return validated;

    const now = Date.now();
    const enabled = input.enabled ?? true;
    const matchers = input.matchers ?? DEFAULT_MATCHERS;
    const promptTemplate = input.promptTemplate ?? "";

    db.prepare(
      `INSERT INTO cortex_triggers
       (trigger_id, autonomic_id, name, kind, enabled, config_json, matchers_json, flow_control_json, prompt_template, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      autonomicId,
      name,
      input.kind,
      enabled ? 1 : 0,
      JSON.stringify(validated.config),
      JSON.stringify(matchers),
      JSON.stringify(validated.flowControl),
      promptTemplate,
      now,
      now,
    );

    const row = db.prepare("SELECT * FROM cortex_triggers WHERE trigger_id = ?").get(id) as TriggerDbRow;
    return { ok: true, trigger: hydrateTriggerRow(row) };
  });

/** Update an existing trigger by id. */
export const updateTrigger = (
  db: AutonomicsDb,
  triggerId: string,
  rawInput: unknown,
): Effect.Effect<TriggerMutationResult, never> =>
  Effect.sync(() => {
    const existing = db.prepare("SELECT * FROM cortex_triggers WHERE trigger_id = ?").get(triggerId) as TriggerDbRow | null;
    if (!existing) {
      return { ok: false, status: 404, code: "not-found", error: `Trigger "${triggerId}" not found.` };
    }
    const decoded = Schema.decodeUnknownEither(UpdateTriggerInputSchema)(rawInput);
    if (Either.isLeft(decoded)) {
      return { ok: false, status: 400, code: "invalid-schema", error: `Invalid trigger update: ${String(decoded.left)}` };
    }
    const input = decoded.right;
    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    if (!nextName) {
      return { ok: false, status: 400, code: "invalid-name", error: 'Field "name" must be non-empty.' };
    }
    const nextKind = input.kind ?? (existing.kind as TriggerKind);
    const nextEnabled = input.enabled ?? (existing.enabled === 1);
    const nextConfig = input.config ?? parseJsonSafe<TriggerConfig>(existing.config_json, {});
    const nextMatchers = input.matchers ?? parseJsonSafe<TriggerMatcherGroup>(existing.matchers_json, DEFAULT_MATCHERS);
    const nextFlowControl = input.flowControl ?? parseJsonSafe<TriggerFlowControl>(existing.flow_control_json, {});
    const nextPrompt = input.promptTemplate ?? existing.prompt_template;

    const validated = validateTriggerRuleFields(nextKind, nextConfig, nextFlowControl, triggerId);
    if (!validated.ok) return validated;

    const now = Date.now();
    db.prepare(
      `UPDATE cortex_triggers
       SET name = ?, kind = ?, enabled = ?, config_json = ?, matchers_json = ?, flow_control_json = ?, prompt_template = ?, updated_at = ?
       WHERE trigger_id = ?`,
    ).run(
      nextName,
      nextKind,
      nextEnabled ? 1 : 0,
      JSON.stringify(validated.config),
      JSON.stringify(nextMatchers),
      JSON.stringify(validated.flowControl),
      nextPrompt,
      now,
      triggerId,
    );

    const row = db.prepare("SELECT * FROM cortex_triggers WHERE trigger_id = ?").get(triggerId) as TriggerDbRow;
    const stats = loadStatsMap(db, row.autonomic_id);
    return { ok: true, trigger: hydrateTriggerRow(row, stats.get(row.trigger_id)) };
  });

/** Enable or pause a trigger. */
export const toggleTrigger = (
  db: AutonomicsDb,
  triggerId: string,
  enabled: boolean,
): Effect.Effect<TriggerMutationResult, never> =>
  updateTrigger(db, triggerId, { enabled });

/** Delete a trigger by id. */
export const deleteTrigger = (
  db: AutonomicsDb,
  triggerId: string,
): Effect.Effect<{ readonly ok: true; readonly id: string; readonly autonomicId: string } | TriggerServiceError, never> =>
  Effect.sync(() => {
    const existing = db
      .prepare("SELECT trigger_id, autonomic_id FROM cortex_triggers WHERE trigger_id = ?")
      .get(triggerId) as { trigger_id: string; autonomic_id: string } | null;
    if (!existing) {
      return { ok: false, status: 404, code: "not-found", error: `Trigger "${triggerId}" not found.` };
    }
    db.prepare("DELETE FROM cortex_triggers WHERE trigger_id = ?").run(triggerId);
    return { ok: true, id: existing.trigger_id, autonomicId: existing.autonomic_id };
  });

/** Record a trigger evaluation in `cortex_trigger_firings`. */
export const recordTriggerFiring = (
  db: AutonomicsDb,
  input: {
    readonly triggerId: string;
    readonly autonomicId: string;
    readonly outcome: TriggerOutcome;
    readonly reason: string;
    readonly eventName?: string;
    readonly dedupeKey?: string;
    readonly renderedPrompt?: string;
    readonly runId?: string;
    readonly simulated?: boolean;
    readonly createdAt?: number;
  },
): Effect.Effect<TriggerFiringRecord, never> =>
  Effect.sync(() => {
    const id = `fire-${crypto.randomBytes(6).toString("hex")}`;
    const createdAt = input.createdAt ?? Date.now();
    db.prepare(
      `INSERT INTO cortex_trigger_firings
       (firing_id, trigger_id, autonomic_id, outcome, reason, event_name, dedupe_key, rendered_prompt, run_id, simulated, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.triggerId,
      input.autonomicId,
      input.outcome,
      input.reason,
      input.eventName ?? null,
      input.dedupeKey ?? null,
      input.renderedPrompt ?? null,
      input.runId ?? null,
      input.simulated ? 1 : 0,
      createdAt,
    );
    return {
      id,
      triggerId: input.triggerId,
      autonomicId: input.autonomicId,
      outcome: input.outcome,
      reason: input.reason,
      eventName: input.eventName ?? null,
      dedupeKey: input.dedupeKey ?? null,
      renderedPrompt: input.renderedPrompt ?? null,
      runId: input.runId ?? null,
      simulated: Boolean(input.simulated),
      createdAt,
    };
  });

/** Query recent trigger firing log rows. */
export const listTriggerFirings = (
  db: AutonomicsDb,
  filter: { readonly autonomicId?: string; readonly triggerId?: string; readonly limit?: number } = {},
): Effect.Effect<readonly TriggerFiringRecord[], never> =>
  Effect.sync(() => {
    const limit = Math.min(200, Math.max(1, Math.floor(filter.limit ?? 50)));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.autonomicId) {
      clauses.push("f.autonomic_id = ?");
      params.push(filter.autonomicId);
    }
    if (filter.triggerId) {
      clauses.push("f.trigger_id = ?");
      params.push(filter.triggerId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db
      .prepare(
        `SELECT f.*, t.name as trigger_name
         FROM cortex_trigger_firings f
         LEFT JOIN cortex_triggers t ON t.trigger_id = f.trigger_id
         ${where}
         ORDER BY f.created_at DESC
         LIMIT ?`,
      )
      .all(...params, limit) as FiringDbRow[];

    return rows.map((r) => ({
      id: r.firing_id,
      triggerId: r.trigger_id,
      autonomicId: r.autonomic_id,
      ...(r.trigger_name ? { triggerName: r.trigger_name } : {}),
      outcome: r.outcome as TriggerOutcome,
      reason: r.reason,
      eventName: r.event_name,
      dedupeKey: r.dedupe_key,
      renderedPrompt: r.rendered_prompt,
      runId: r.run_id,
      simulated: r.simulated === 1,
      createdAt: r.created_at,
    }));
  });

/**
 * 0-token Test-Fire / Simulate: evaluates full trigger rule config (saved or draft)
 * against a custom sample JSON event payload AND/OR recorded StimulusPipeline events.
 * Strictly read-only (`tokensUsed: 0`, `readOnly: true`).
 */
export const simulateTrigger = (
  db: AutonomicsDb,
  rawInput: unknown,
  inboxOpts: BotInboxOptions = {},
): Effect.Effect<{ readonly ok: true; readonly result: SimulateTriggerResult } | TriggerServiceError, never> =>
  Effect.gen(function* () {
    const decoded = Schema.decodeUnknownEither(SimulateTriggerInputSchema)(rawInput);
    if (Either.isLeft(decoded)) {
      return { ok: false as const, status: 400 as const, code: "invalid-schema", error: `Invalid simulate input: ${String(decoded.left)}` };
    }
    const input = decoded.right;

    let rule: {
      readonly id: string;
      readonly autonomicId: string;
      readonly name: string;
      readonly kind: TriggerKind;
      readonly enabled: boolean;
      readonly config: TriggerConfig;
      readonly matchers: TriggerMatcherGroup;
      readonly flowControl: TriggerFlowControl;
      readonly promptTemplate: string;
    } | null = null;

    if (input.draft) {
      rule = {
        id: input.draft.id?.trim() || "draft-trigger",
        autonomicId: input.draft.autonomicId.trim() || "autonomic",
        name: input.draft.name.trim() || "Untitled trigger",
        kind: input.draft.kind,
        enabled: input.draft.enabled ?? true,
        config: input.draft.config ?? {},
        matchers: input.draft.matchers ?? DEFAULT_MATCHERS,
        flowControl: input.draft.flowControl ?? {},
        promptTemplate: input.draft.promptTemplate ?? "",
      };
    } else if (input.triggerId) {
      const saved = yield* getTrigger(db, input.triggerId);
      if (!saved) {
        return { ok: false as const, status: 404 as const, code: "not-found", error: `Trigger "${input.triggerId}" not found.` };
      }
      rule = saved;
    } else {
      return { ok: false as const, status: 400 as const, code: "missing-rule", error: 'Provide either "triggerId" or "draft".' };
    }

    const nowTs = input.sampleEvent?.timestamp ?? Date.now();
    const eventName =
      input.sampleEvent?.name?.trim() ||
      rule.config.eventName?.trim() ||
      (rule.kind === "schedule"
        ? "schedule.tick"
        : rule.kind === "webhook"
          ? rule.config.webhook?.eventName?.trim() || "webhook.received"
          : rule.kind === "mcp_poll"
          ? rule.config.mcpPoll?.eventName?.trim() || "mcp_poll.delta"
          : rule.kind === "delta_poll"
            ? rule.config.deltaPoll?.eventName?.trim() || "delta_poll.item"
            : rule.kind === "socket"
              ? rule.config.socket?.eventName?.trim() || "socket.event"
              : rule.kind === "local_watch"
                ? rule.config.localWatch?.eventName?.trim() || "local_watch.changed"
                : rule.kind === "condition"
                  ? `condition.${rule.config.conditionMetric ?? "metric"}`
                  : "manual.trigger");
    const payload = (input.sampleEvent?.payload ?? {}) as Record<string, unknown>;

    const promptEval = renderTriggerPromptTemplate(rule.promptTemplate, {
      eventName,
      payload,
      trigger: { id: rule.id, name: rule.name, kind: rule.kind, autonomicId: rule.autonomicId },
      nowIso: new Date(nowTs).toISOString(),
    });

    const dedupeKey = rule.flowControl.dedupeKeyTemplate?.trim()
      ? renderTriggerPromptTemplate(rule.flowControl.dedupeKeyTemplate.trim(), {
          eventName,
          payload,
          trigger: { id: rule.id, name: rule.name, kind: rule.kind, autonomicId: rule.autonomicId },
          nowIso: new Date(nowTs).toISOString(),
        }).rendered
      : null;

    let recordedSummary: { readonly eventCount: number; readonly wouldFire: number; readonly suppressed: number } | undefined;
    if (input.includeRecorded) {
      const rec = yield* simulateBotInboxTriggers(
        {
          ...(rule.config.ruleId ? { ruleId: rule.config.ruleId } : {}),
          ...(input.maxSamples !== undefined ? { maxSamples: input.maxSamples } : {}),
        },
        { db, ...inboxOpts },
      );
      const suppressed = Math.max(0, rec.simulation.totalEvaluated - rec.simulation.wouldFire);
      recordedSummary = { eventCount: rec.eventCount, wouldFire: rec.simulation.wouldFire, suppressed };
    }

    const finish = (
      matched: boolean,
      outcome: TriggerOutcome,
      reason: string,
      failedConditions: readonly string[] = [],
    ): { readonly ok: true; readonly result: SimulateTriggerResult } => ({
      ok: true,
      result: {
        matched,
        outcome,
        reason,
        failedConditions: [...failedConditions],
        renderedPrompt: promptEval.rendered,
        unresolvedVariables: [...promptEval.unresolved],
        dedupeKey,
        tokensUsed: 0,
        readOnly: true,
        ...(recordedSummary ? { recordedSummary } : {}),
      },
    });

    if (!rule.enabled) {
      return finish(false, "disabled", "Trigger is paused (enabled: false).");
    }

    if (rule.kind === "event") {
      const pattern = rule.config.eventName?.trim() ?? "";
      if (!pattern) return finish(false, "suppressed", "Event trigger has no eventName configured.");
      if (!matchEventName(pattern, eventName)) {
        return finish(false, "suppressed", `Event "${eventName}" does not match pattern "${pattern}".`);
      }
    } else if (rule.kind === "schedule") {
      if (rule.config.quietHoursStart && rule.config.quietHoursEnd) {
        if (isInQuietHours(rule.config.quietHoursStart, rule.config.quietHoursEnd, nowTs)) {
          return finish(false, "quiet_hours", `Suppressed during quiet hours (${rule.config.quietHoursStart}–${rule.config.quietHoursEnd} UTC).`);
        }
      }
    } else if (rule.kind === "condition") {
      const metric = rule.config.conditionMetric;
      const threshold = rule.config.conditionThreshold;
      if (metric && threshold !== undefined) {
        const observed = Number(resolveDotPath(payload, metric) ?? resolveDotPath(payload, "value"));
        if (!Number.isFinite(observed)) {
          return finish(false, "suppressed", `Sample payload missing numeric metric "${metric}".`);
        }
        if (observed < threshold) {
          return finish(false, "suppressed", `Condition ${metric} (${observed}) is below threshold (${threshold}).`);
        }
      }
    }

    const matcherRes = evaluateMatchers(rule.matchers, payload);
    if (!matcherRes.matched) {
      return finish(
        false,
        "suppressed",
        `Matcher failed (${rule.matchers.logic.toUpperCase()}): ${matcherRes.failedConditions.join("; ")}`,
        matcherRes.failedConditions,
      );
    }

    if (input.triggerId) {
      const recent = yield* listTriggerFirings(db, { triggerId: rule.id, limit: 100 });
      const matchedRecent = recent.filter((f) => f.outcome === "matched" && !f.simulated);

      if (rule.flowControl.cooldownSeconds && rule.flowControl.cooldownSeconds > 0 && matchedRecent.length > 0) {
        const elapsedSec = Math.floor((nowTs - matchedRecent[0]!.createdAt) / 1000);
        if (elapsedSec >= 0 && elapsedSec < rule.flowControl.cooldownSeconds) {
          return finish(
            false,
            "cooldown",
            `Cooldown active (${rule.flowControl.cooldownSeconds - elapsedSec}s remaining of ${rule.flowControl.cooldownSeconds}s window).`,
          );
        }
      }

      if (rule.flowControl.debounceSeconds && rule.flowControl.debounceSeconds > 0 && matchedRecent.length > 0) {
        const elapsedSec = Math.floor((nowTs - matchedRecent[0]!.createdAt) / 1000);
        if (elapsedSec >= 0 && elapsedSec < rule.flowControl.debounceSeconds) {
          return finish(false, "suppressed", `Debounced (${rule.flowControl.debounceSeconds - elapsedSec}s remaining in debounce window).`);
        }
      }

      if (dedupeKey && matchedRecent.some((f) => f.dedupeKey === dedupeKey)) {
        return finish(false, "deduped", `Suppressed by dedupe key "${dedupeKey}" (already fired).`);
      }

      if (rule.flowControl.rateLimitPerHour && rule.flowControl.rateLimitPerHour > 0) {
        const oneHourAgo = nowTs - 3_600_000;
        const lastHourCount = matchedRecent.filter((f) => f.createdAt >= oneHourAgo).length;
        if (lastHourCount >= rule.flowControl.rateLimitPerHour) {
          return finish(
            false,
            "rate_limited",
            `Rate limit reached (${lastHourCount}/${rule.flowControl.rateLimitPerHour} runs in the last hour).`,
          );
        }
      }
    }

    const precheckCmd = rule.flowControl.precheckCommand?.trim();
    if (rule.flowControl.precheckEnabled !== false && precheckCmd) {
      const precheckRes = yield* evaluateCommandPrecheck({
        command: precheckCmd,
        ...(rule.flowControl.precheckCwd?.trim() ? { cwd: rule.flowControl.precheckCwd.trim() } : {}),
        ...(rule.flowControl.precheckTimeoutMs !== undefined
          ? { timeoutMs: rule.flowControl.precheckTimeoutMs }
          : {}),
        ...(rule.flowControl.precheckWakeOnTimeout !== undefined
          ? { wakeOnTimeout: rule.flowControl.precheckWakeOnTimeout }
          : {}),
      });
      if (!precheckRes.wake) {
        return finish(
          false,
          "suppressed",
          `Precheck command suppressed (${precheckRes.reason ?? "failed"}).`,
        );
      }
    }

    return finish(true, "matched", `Matched ${rule.kind} trigger "${rule.name}" for event "${eventName}".`);
  });
