/**
 * Dynamic Subagent Workers service (Item 179).
 *
 * Single shared backend resource used by:
 * - `GET /api/autonomics/:id/workers`
 * - `POST /api/autonomics/:id/workers` (spawn with auto-provisioned chat session)
 * - `POST /api/autonomics/:id/workers/:workerId/stop` & `/resume`
 * - `DELETE /api/autonomics/:id/workers/:workerId`
 * - `listAutonomics` (attaches nested `workers` array for sidebar tree)
 * - Chat parity tools (`spawn_worker`, `list_workers`, `message_worker`, `stop_worker`)
 *
 * Enforces fail-closed monotonic Tool Posture narrowing (`child ⊆ parent`):
 * `read-only` (0) <= `explicit` (1) <= `auto` (2).
 */
import { randomUUID } from "node:crypto";
import { Schema } from "effect";
import {
  appendChatTurn,
  createChatSession,
  deleteChatSession,
  updateSessionLastUsed,
} from "../db/chat-queries.js";
import { getGatewayAgent, type GatewayAgentRow } from "../db/queries.js";
import {
  asOptionalString,
  isRecord,
  readStoredMaxIterations,
  readStoredMcpServerIds,
  resolveProviderForModel,
} from "./autonomics-config.js";
import {
  readStoredEgress,
  readStoredStrategy,
  readStoredTierProfile,
} from "./autonomics-policy.js";
import { isPostureNarrowerOrEqual } from "./fleet-team.js";
import { parseToolPosture, type ToolPosture } from "./tool-posture.js";

/** SQLite handle matching `db/queries.ts` (zero new `bun:sqlite` imports). */
export type BotWorkersDb = Parameters<typeof getGatewayAgent>[0];

/** Apply the `cortex_bot_workers` schema and indexes (idempotent). */
export function applyBotWorkersSchema(db: BotWorkersDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cortex_bot_workers (
      id             TEXT PRIMARY KEY,
      parent_bot_id  TEXT    NOT NULL REFERENCES cortex_agents(agent_id) ON DELETE CASCADE,
      name           TEXT    NOT NULL,
      slug           TEXT    NOT NULL,
      session_id     TEXT    NOT NULL REFERENCES cortex_chat_sessions(session_id) ON DELETE CASCADE,
      status         TEXT    NOT NULL DEFAULT 'idle',
      provider       TEXT    NOT NULL,
      model          TEXT,
      tool_posture   TEXT    NOT NULL DEFAULT 'read-only',
      budget_cap_usd REAL,
      cost_usd       REAL    NOT NULL DEFAULT 0,
      created_at     INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      parent_run_id  TEXT,
      sub_agent_id   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bot_workers_parent
      ON cortex_bot_workers(parent_bot_id, last_active_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_workers_parent_slug
      ON cortex_bot_workers(parent_bot_id, slug);
  `);
  // Safe idempotent migration for databases created before runtime subagent bridging.
  const cols = new Set(
    (db.prepare("PRAGMA table_info(cortex_bot_workers)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!cols.has("parent_run_id")) {
    db.exec("ALTER TABLE cortex_bot_workers ADD COLUMN parent_run_id TEXT;");
  }
  if (!cols.has("sub_agent_id")) {
    db.exec("ALTER TABLE cortex_bot_workers ADD COLUMN sub_agent_id TEXT;");
  }
  if (!cols.has("archived_at")) {
    db.exec("ALTER TABLE cortex_bot_workers ADD COLUMN archived_at INTEGER;");
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_workers_parent_subagent
      ON cortex_bot_workers(parent_bot_id, sub_agent_id)
      WHERE sub_agent_id IS NOT NULL;
  `);
}

/** Effect Schema for a dynamic worker's lifecycle status. */
export const BotWorkerStatusSchema = Schema.Literal(
  "running",
  "idle",
  "waiting",
  "completed",
  "failed",
  "stopped",
);

/** Supported dynamic worker statuses. */
export type BotWorkerStatus = Schema.Schema.Type<typeof BotWorkerStatusSchema>;

/** Persisted dynamic subagent worker attached to a parent Bot. */
export interface BotWorkerRecord {
  readonly id: string;
  readonly parentBotId: string;
  readonly name: string;
  readonly slug: string;
  readonly sessionId: string;
  readonly status: BotWorkerStatus;
  readonly provider: string;
  readonly model: string | null;
  readonly toolPosture: ToolPosture;
  readonly budgetCapUsd?: number;
  readonly costUsd: number;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly parentRunId?: string | null;
  readonly subAgentId?: string | null;
}

/** Input accepted by {@link spawnBotWorker} and `POST /api/autonomics/:id/workers`. */
export interface SpawnBotWorkerInput {
  readonly name?: unknown;
  readonly slug?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly toolPosture?: unknown;
  readonly budgetCapUsd?: unknown;
  readonly systemPrompt?: unknown;
  readonly status?: unknown;
  readonly parentRunId?: unknown;
  readonly subAgentId?: unknown;
  readonly wakeParentOnDone?: unknown;
}

/** Validation or lookup error returned by worker operations. */
export interface BotWorkerError {
  readonly ok: false;
  readonly status: 400 | 404 | 409;
  readonly code: string;
  readonly error: string;
}

export type BotWorkerResult =
  | { readonly ok: true; readonly worker: BotWorkerRecord }
  | BotWorkerError;

export type ListBotWorkersResult =
  | { readonly ok: true; readonly botId: string; readonly workers: readonly BotWorkerRecord[] }
  | BotWorkerError;

export type MessageBotWorkerResult =
  | {
      readonly ok: true;
      readonly worker: BotWorkerRecord;
      readonly sessionId: string;
      readonly message: string;
    }
  | BotWorkerError;

export type DeleteBotWorkerResult =
  | { readonly ok: true; readonly id: string; readonly parentBotId: string; readonly sessionId: string }
  | BotWorkerError;

export type ArchiveBotWorkerResult =
  | { readonly ok: true; readonly id: string; readonly parentBotId: string; readonly archivedAt: number }
  | BotWorkerError;

export type ClearCompletedWorkersResult =
  | {
      readonly ok: true;
      readonly botId: string;
      readonly clearedCount: number;
      readonly clearedIds: readonly string[];
    }
  | BotWorkerError;

interface WorkerRow {
  readonly id: string;
  readonly parent_bot_id: string;
  readonly name: string;
  readonly slug: string;
  readonly session_id: string;
  readonly status: string;
  readonly provider: string;
  readonly model: string | null;
  readonly tool_posture: string;
  readonly budget_cap_usd: number | null;
  readonly cost_usd: number;
  readonly created_at: number;
  readonly last_active_at: number;
  readonly parent_run_id?: string | null;
  readonly sub_agent_id?: string | null;
}

const VALID_WORKER_STATUSES = new Set<string>([
  "running",
  "idle",
  "waiting",
  "completed",
  "failed",
  "stopped",
]);

const WORKER_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function parseConfigJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isConfiguredAutonomic(config: Record<string, unknown>): boolean {
  return isRecord(config.autonomic) && isRecord(config.autonomic.manifest);
}

function normalizeStatus(raw: string): BotWorkerStatus {
  return VALID_WORKER_STATUSES.has(raw) ? (raw as BotWorkerStatus) : "idle";
}

function rowToWorker(row: WorkerRow): BotWorkerRecord {
  return {
    id: row.id,
    parentBotId: row.parent_bot_id,
    name: row.name,
    slug: row.slug,
    sessionId: row.session_id,
    status: normalizeStatus(row.status),
    provider: row.provider,
    model: row.model ?? null,
    toolPosture: parseToolPosture(row.tool_posture) ?? "read-only",
    ...(row.budget_cap_usd !== null && Number.isFinite(row.budget_cap_usd)
      ? { budgetCapUsd: row.budget_cap_usd }
      : {}),
    costUsd: Number.isFinite(row.cost_usd) ? row.cost_usd : 0,
    createdAt: row.created_at,
    lastActiveAt: row.last_active_at,
    ...(row.parent_run_id ? { parentRunId: row.parent_run_id } : {}),
    ...(row.sub_agent_id ? { subAgentId: row.sub_agent_id } : {}),
  };
}

/** Slugify a worker name into a lowercase URL-safe identifier (max 64 chars). */
export function slugifyWorkerSlug(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_]+$/, "")
    .slice(0, 64);
}

function loadConfiguredParent(
  db: BotWorkersDb,
  parentBotId: string,
): { readonly ok: true; readonly row: GatewayAgentRow; readonly config: Record<string, unknown> } | BotWorkerError {
  const row = getGatewayAgent(db, parentBotId);
  if (!row) {
    return {
      ok: false,
      status: 404,
      code: "not-found",
      error: `Autonomic "${parentBotId}" not found.`,
    };
  }
  const config = parseConfigJson(row.config);
  if (!isConfiguredAutonomic(config)) {
    return {
      ok: false,
      status: 404,
      code: "not-found",
      error: `Agent "${parentBotId}" is not a configured autonomic.`,
    };
  }
  return { ok: true, row, config };
}

function buildWorkerSessionConfig(
  parentRow: GatewayAgentRow,
  parentConfig: Record<string, unknown>,
  worker: {
    readonly id: string;
    readonly name: string;
    readonly slug: string;
    readonly provider: string;
    readonly model: string | null;
    readonly toolPosture: ToolPosture;
    readonly budgetCapUsd?: number | undefined;
    readonly systemPrompt?: string | undefined;
  },
): Record<string, unknown> {
  const strategy = readStoredStrategy(parentConfig);
  const tierProfile = readStoredTierProfile(parentConfig);
  const egress = readStoredEgress(parentConfig);
  const maxIterations = readStoredMaxIterations(parentConfig);
  const askBeforeRiskyTools = parentConfig.askBeforeRiskyTools !== false;
  const mcpServerIds = readStoredMcpServerIds(parentConfig);
  const inheritedPrompt = asOptionalString(parentConfig.systemPrompt);
  const effectivePrompt =
    worker.systemPrompt ??
    (inheritedPrompt
      ? `${inheritedPrompt}\n\nYou are subagent worker "${worker.name}" (${worker.slug}) for parent bot "${parentRow.name || parentRow.agent_id}".`
      : `You are subagent worker "${worker.name}" (${worker.slug}) for parent bot "${parentRow.name || parentRow.agent_id}".`);

  return {
    provider: worker.provider,
    ...(worker.model ? { model: worker.model } : {}),
    toolPosture: worker.toolPosture,
    ...(strategy ? { strategy } : {}),
    ...(tierProfile ? { tierProfile } : {}),
    ...(egress ? { egress } : {}),
    maxIterations,
    askBeforeRiskyTools,
    ...(worker.budgetCapUsd !== undefined ? { budget: { costLimit: worker.budgetCapUsd } } : {}),
    ...(mcpServerIds.length > 0 && worker.toolPosture !== "read-only"
      ? { mcpServerIds: [...mcpServerIds] }
      : {}),
    systemPrompt: effectivePrompt,
    memory: { working: true, episodic: false, semantic: false },
    parentBotId: parentRow.agent_id,
    workerId: worker.id,
    workerSlug: worker.slug,
    isBotWorkerChat: true,
  };
}

/** Batch-load all active (non-archived) workers grouped by `parentBotId` for `listAutonomics` (avoids N+1 queries). */
export function listAllBotWorkersByParent(
  db: BotWorkersDb,
): ReadonlyMap<string, readonly BotWorkerRecord[]> {
  const rows = db
    .prepare(
      `SELECT id, parent_bot_id, name, slug, session_id, status, provider, model,
              tool_posture, budget_cap_usd, cost_usd, created_at, last_active_at,
              parent_run_id, sub_agent_id
       FROM cortex_bot_workers
       WHERE archived_at IS NULL
       ORDER BY last_active_at DESC, created_at DESC`,
    )
    .all() as WorkerRow[];

  const map = new Map<string, BotWorkerRecord[]>();
  for (const row of rows) {
    const worker = rowToWorker(row);
    const bucket = map.get(worker.parentBotId);
    if (bucket) bucket.push(worker);
    else map.set(worker.parentBotId, [worker]);
  }
  return map;
}

/** List all active (non-archived) dynamic workers belonging to a configured parent Bot. */
export function listBotWorkers(db: BotWorkersDb, parentBotId: string): ListBotWorkersResult {
  const parent = loadConfiguredParent(db, parentBotId);
  if (!parent.ok) return parent;
  const rows = db
    .prepare(
      `SELECT id, parent_bot_id, name, slug, session_id, status, provider, model,
              tool_posture, budget_cap_usd, cost_usd, created_at, last_active_at,
              parent_run_id, sub_agent_id
       FROM cortex_bot_workers
       WHERE parent_bot_id = ? AND archived_at IS NULL
       ORDER BY last_active_at DESC, created_at DESC`,
    )
    .all(parentBotId) as WorkerRow[];
  return { ok: true, botId: parentBotId, workers: rows.map(rowToWorker) };
}

/** Look up a single non-archived worker belonging to `parentBotId` by id or slug. */
export function getBotWorker(
  db: BotWorkersDb,
  parentBotId: string,
  workerIdOrSlug: string,
): BotWorkerResult {
  const row = db
    .prepare(
      `SELECT id, parent_bot_id, name, slug, session_id, status, provider, model,
              tool_posture, budget_cap_usd, cost_usd, created_at, last_active_at,
              parent_run_id, sub_agent_id
       FROM cortex_bot_workers
       WHERE parent_bot_id = ? AND archived_at IS NULL AND (id = ? OR slug = ?)
       LIMIT 1`,
    )
    .get(parentBotId, workerIdOrSlug, workerIdOrSlug) as WorkerRow | null;
  if (!row) {
    return {
      ok: false,
      status: 404,
      code: "worker-not-found",
      error: `Worker "${workerIdOrSlug}" not found under bot "${parentBotId}".`,
    };
  }
  return { ok: true, worker: rowToWorker(row) };
}

/**
 * Spawn a new dynamic subagent worker under `parentBotId` with an
 * auto-provisioned dedicated chat session and fail-closed `child ⊆ parent`
 * Tool Posture narrowing.
 */
export function spawnBotWorker(
  db: BotWorkersDb,
  parentBotId: string,
  input: SpawnBotWorkerInput,
): BotWorkerResult {
  const parent = loadConfiguredParent(db, parentBotId);
  if (!parent.ok) return parent;

  const rawName = asOptionalString(input.name);
  const rawSlug = asOptionalString(input.slug);
  const name = rawName ?? rawSlug;
  if (!name) {
    return {
      ok: false,
      status: 400,
      code: "invalid-worker-name",
      error: 'Field "name" must be a non-empty string.',
    };
  }

  const baseSlug = rawSlug ? slugifyWorkerSlug(rawSlug) : slugifyWorkerSlug(name);
  if (!baseSlug || !WORKER_SLUG_RE.test(baseSlug)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-worker-slug",
      error: 'Field "slug" must be 1-64 lowercase letters, digits, hyphens, or underscores.',
    };
  }

  // Ensure slug uniqueness per parent bot (auto-suffix if user didn't pass explicit conflicting slug).
  const existingSlug = db
    .prepare("SELECT id FROM cortex_bot_workers WHERE parent_bot_id = ? AND slug = ?")
    .get(parentBotId, baseSlug) as { id: string } | null;

  let slug = baseSlug;
  if (existingSlug) {
    if (rawSlug) {
      return {
        ok: false,
        status: 409,
        code: "worker-slug-exists",
        error: `Worker slug "${baseSlug}" already exists under bot "${parentBotId}".`,
      };
    }
    const suffix = randomUUID().slice(0, 6);
    slug = `${baseSlug.slice(0, 57)}-${suffix}`;
  }

  const parentPosture: ToolPosture = parseToolPosture(parent.config.toolPosture) ?? "explicit";
  let childPosture: ToolPosture = "read-only";
  if (input.toolPosture !== undefined && input.toolPosture !== null && input.toolPosture !== "") {
    const parsed = parseToolPosture(input.toolPosture);
    if (!parsed) {
      return {
        ok: false,
        status: 400,
        code: "invalid-tool-posture",
        error: 'Field "toolPosture" must be "read-only", "explicit", or "auto".',
      };
    }
    childPosture = parsed;
  }

  if (!isPostureNarrowerOrEqual(parentPosture, childPosture)) {
    return {
      ok: false,
      status: 400,
      code: "posture-escalation-rejected",
      error: `Monotonic narrowing violation: parent posture "${parentPosture}" cannot grant "${childPosture}" to worker "${slug}" (child ⊆ parent required).`,
    };
  }

  const parentProvider = asOptionalString(parent.config.provider) ?? "anthropic";
  const parentModel = asOptionalString(parent.config.model);
  const explicitProvider = asOptionalString(input.provider);
  const explicitModel = asOptionalString(input.model);
  const effectiveModel = explicitModel ?? (explicitProvider && explicitProvider !== parentProvider ? undefined : parentModel);
  const providerRes = resolveProviderForModel(explicitProvider, effectiveModel, parentProvider);
  if (!providerRes.ok) {
    return {
      ok: false,
      status: 400,
      code: providerRes.code,
      error: providerRes.error,
    };
  }
  const provider = providerRes.provider;
  const model = effectiveModel ?? null;

  let budgetCapUsd: number | undefined;
  if (input.budgetCapUsd !== undefined && input.budgetCapUsd !== null && input.budgetCapUsd !== "") {
    const num = typeof input.budgetCapUsd === "number" ? input.budgetCapUsd : Number(input.budgetCapUsd);
    if (!Number.isFinite(num) || num <= 0) {
      return {
        ok: false,
        status: 400,
        code: "invalid-budget-cap",
        error: 'Field "budgetCapUsd" must be a positive number.',
      };
    }
    budgetCapUsd = num;
  }

  let initialStatus: BotWorkerStatus = "idle";
  if (input.status !== undefined && input.status !== null && input.status !== "") {
    if (typeof input.status !== "string" || !VALID_WORKER_STATUSES.has(input.status)) {
      return {
        ok: false,
        status: 400,
        code: "invalid-worker-status",
        error: 'Field "status" must be one of running, idle, waiting, completed, failed, stopped.',
      };
    }
    initialStatus = input.status as BotWorkerStatus;
  }

  const systemPrompt = asOptionalString(input.systemPrompt);
  const id = `wrk_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const now = Date.now();
  const sessionConfig = buildWorkerSessionConfig(parent.row, parent.config, {
    id,
    name,
    slug,
    provider,
    model,
    toolPosture: childPosture,
    budgetCapUsd,
    systemPrompt,
  });

  const sessionId = createChatSession(db, {
    name: `${parent.row.name || parentBotId} / ${slug}`,
    agentConfig: sessionConfig,
    stableAgentId: `${parentBotId}::${slug}`,
  });

  const parentRunId = asOptionalString(input.parentRunId) ?? null;
  const subAgentId = asOptionalString(input.subAgentId) ?? null;

  db.prepare(
    `INSERT INTO cortex_bot_workers
       (id, parent_bot_id, name, slug, session_id, status, provider, model, tool_posture, budget_cap_usd, cost_usd, created_at, last_active_at, parent_run_id, sub_agent_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
  ).run(
    id,
    parentBotId,
    name,
    slug,
    sessionId,
    initialStatus,
    provider,
    model,
    childPosture,
    budgetCapUsd ?? null,
    now,
    now,
    parentRunId,
    subAgentId,
  );

  return getBotWorker(db, parentBotId, id);
}

/** Look up a single worker by its runtime `subAgentId` (optionally scoped to `parentBotId`). */
export function findBotWorkerBySubAgentId(
  db: BotWorkersDb,
  subAgentId: string,
  parentBotId?: string,
): BotWorkerRecord | null {
  const row = parentBotId
    ? (db
        .prepare(
          `SELECT id, parent_bot_id, name, slug, session_id, status, provider, model,
                  tool_posture, budget_cap_usd, cost_usd, created_at, last_active_at,
                  parent_run_id, sub_agent_id
           FROM cortex_bot_workers
           WHERE parent_bot_id = ? AND sub_agent_id = ?
           LIMIT 1`,
        )
        .get(parentBotId, subAgentId) as WorkerRow | null)
    : (db
        .prepare(
          `SELECT id, parent_bot_id, name, slug, session_id, status, provider, model,
                  tool_posture, budget_cap_usd, cost_usd, created_at, last_active_at,
                  parent_run_id, sub_agent_id
           FROM cortex_bot_workers
           WHERE sub_agent_id = ?
           LIMIT 1`,
        )
        .get(subAgentId) as WorkerRow | null);
  return row ? rowToWorker(row) : null;
}

/** Update a worker's status and optional cumulative cost without overwriting other fields. */
export function updateBotWorkerRuntimeState(
  db: BotWorkersDb,
  parentBotId: string,
  workerId: string,
  patch: { readonly status?: BotWorkerStatus; readonly costUsd?: number; readonly lastActiveAt?: number },
): BotWorkerRecord | null {
  const existing = getBotWorker(db, parentBotId, workerId);
  if (!existing.ok) return null;
  const nextStatus = patch.status ?? existing.worker.status;
  const nextCost =
    typeof patch.costUsd === "number" && Number.isFinite(patch.costUsd) && patch.costUsd > existing.worker.costUsd
      ? patch.costUsd
      : existing.worker.costUsd;
  const nextTs = patch.lastActiveAt ?? Date.now();
  db.prepare(
    `UPDATE cortex_bot_workers
     SET status = ?, cost_usd = ?, last_active_at = ?
     WHERE id = ? AND parent_bot_id = ?`,
  ).run(nextStatus, nextCost, nextTs, existing.worker.id, parentBotId);
  const updated = getBotWorker(db, parentBotId, existing.worker.id);
  return updated.ok ? updated.worker : null;
}

/** Update a worker's lifecycle status (`stop` -> `"stopped"`, `resume` -> `"idle"`). */
export function updateBotWorkerStatus(
  db: BotWorkersDb,
  parentBotId: string,
  workerId: string,
  status: BotWorkerStatus,
): BotWorkerResult {
  const existing = getBotWorker(db, parentBotId, workerId);
  if (!existing.ok) return existing;
  const now = Date.now();
  db.prepare(
    `UPDATE cortex_bot_workers SET status = ?, last_active_at = ? WHERE id = ? AND parent_bot_id = ?`,
  ).run(status, now, existing.worker.id, parentBotId);
  return getBotWorker(db, parentBotId, existing.worker.id);
}

/** Stop an active/idle worker. */
export function stopBotWorker(
  db: BotWorkersDb,
  parentBotId: string,
  workerId: string,
): BotWorkerResult {
  return updateBotWorkerStatus(db, parentBotId, workerId, "stopped");
}

/** Resume a stopped/completed/failed worker back to `idle`. */
export function resumeBotWorker(
  db: BotWorkersDb,
  parentBotId: string,
  workerId: string,
): BotWorkerResult {
  return updateBotWorkerStatus(db, parentBotId, workerId, "idle");
}

/**
 * Append a directive message into a worker's dedicated chat session so the
 * user or parent Bot can steer it directly. Refuses stopped workers. The `worker.message` op then starts
 * a real turn (`startWorkerMessageTurn`) and passes `skipTranscript` so the directive is stored once.
 */
export function messageBotWorker(
  db: BotWorkersDb,
  parentBotId: string,
  workerId: string,
  message: string,
  opts?: { readonly skipTranscript?: boolean },
): MessageBotWorkerResult {
  const trimmed = message.trim();
  if (!trimmed) {
    return {
      ok: false,
      status: 400,
      code: "empty-message",
      error: 'Field "message" must be a non-empty string.',
    };
  }
  const existing = getBotWorker(db, parentBotId, workerId);
  if (!existing.ok) return existing;
  if (existing.worker.status === "stopped") {
    return {
      ok: false,
      status: 409,
      code: "worker-stopped",
      error: `Worker "${existing.worker.slug}" is stopped. Resume it before sending messages.`,
    };
  }

  // `skipTranscript`: the caller runs a real turn that stores the directive itself (`bot-worker-message-turn.ts`).
  if (opts?.skipTranscript !== true) {
    appendChatTurn(db, {
      sessionId: existing.worker.sessionId,
      role: "user",
      content: trimmed,
      tokensUsed: 0,
    });
    updateSessionLastUsed(db, existing.worker.sessionId);
  }

  const now = Date.now();
  const nextStatus: BotWorkerStatus =
    existing.worker.status === "completed" || existing.worker.status === "failed"
      ? "idle"
      : existing.worker.status;
  db.prepare(
    `UPDATE cortex_bot_workers SET status = ?, last_active_at = ? WHERE id = ? AND parent_bot_id = ?`,
  ).run(nextStatus, now, existing.worker.id, parentBotId);

  const updated = getBotWorker(db, parentBotId, existing.worker.id);
  if (!updated.ok) return updated;
  return {
    ok: true,
    worker: updated.worker,
    sessionId: updated.worker.sessionId,
    message: trimmed,
  };
}

/** Archive a single non-running worker so it leaves the active sidebar tree without losing its transcript. */
export function archiveBotWorker(
  db: BotWorkersDb,
  parentBotId: string,
  workerId: string,
): ArchiveBotWorkerResult {
  const existing = getBotWorker(db, parentBotId, workerId);
  if (!existing.ok) return existing;
  if (existing.worker.status === "running") {
    return {
      ok: false,
      status: 409,
      code: "worker-running",
      error: `Worker "${existing.worker.slug}" is running. Stop it before archiving.`,
    };
  }
  const archivedAt = Date.now();
  db.prepare(
    `UPDATE cortex_bot_workers SET archived_at = ? WHERE id = ? AND parent_bot_id = ?`,
  ).run(archivedAt, existing.worker.id, parentBotId);
  return {
    ok: true,
    id: existing.worker.id,
    parentBotId,
    archivedAt,
  };
}

/** Archive all non-running workers under `parentBotId` while preserving active running workers. */
export function clearCompletedBotWorkers(
  db: BotWorkersDb,
  parentBotId: string,
): ClearCompletedWorkersResult {
  const parent = loadConfiguredParent(db, parentBotId);
  if (!parent.ok) return parent;
  const rows = db
    .prepare(
      `SELECT id FROM cortex_bot_workers
       WHERE parent_bot_id = ? AND archived_at IS NULL AND status != 'running'`,
    )
    .all(parentBotId) as Array<{ id: string }>;
  const clearedIds = rows.map((r) => r.id);
  if (clearedIds.length > 0) {
    const now = Date.now();
    db.prepare(
      `UPDATE cortex_bot_workers
       SET archived_at = ?
       WHERE parent_bot_id = ? AND archived_at IS NULL AND status != 'running'`,
    ).run(now, parentBotId);
  }
  return {
    ok: true,
    botId: parentBotId,
    clearedCount: clearedIds.length,
    clearedIds,
  };
}

/** Delete a worker and its dedicated chat session. */
export function deleteBotWorker(
  db: BotWorkersDb,
  parentBotId: string,
  workerId: string,
): DeleteBotWorkerResult {
  const existing = getBotWorker(db, parentBotId, workerId);
  if (!existing.ok) return existing;
  db.prepare(`DELETE FROM cortex_bot_workers WHERE id = ? AND parent_bot_id = ?`).run(
    existing.worker.id,
    parentBotId,
  );
  deleteChatSession(db, existing.worker.sessionId);
  return {
    ok: true,
    id: existing.worker.id,
    parentBotId,
    sessionId: existing.worker.sessionId,
  };
}
