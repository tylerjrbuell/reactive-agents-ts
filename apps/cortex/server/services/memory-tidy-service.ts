/**
 * Cortex Memory Pinned Core, Tier-0 `tidyMemory`, Zettelkasten Graph, and
 * Scheduled Tidy policy service.
 *
 * Delegates 100% of pin/tidy/link operations directly to `@reactive-agents/memory`
 * (`SemanticMemoryService`, `tidyMemory`, `ZettelkastenService`, `MemoryDatabaseLive`).
 * Never duplicates tidy logic in Cortex and never opens `bun:sqlite` directly.
 */
import { Effect, Layer } from "effect";
import {
  DEFAULT_MEMORY_TIDY_POLICY,
  MemoryDatabase,
  MemoryDatabaseLive,
  MemoryIdSchema,
  SemanticMemoryService,
  SemanticMemoryServiceLive,
  ZettelkastenService,
  ZettelkastenServiceLive,
  defaultMemoryConfig,
  tidyMemory,
  type LinkType,
  type MemoryTidyPolicy,
  type MemoryTidyReport,
  type SemanticEntry,
} from "@reactive-agents/memory";
import type { CortexDb } from "../db/toolset-queries.js";

/** One node in an agent's Zettelkasten memory graph. */
export interface MemoryGraphNode {
  readonly id: string;
  readonly summary: string;
  readonly content: string;
  readonly importance: number;
  readonly pinned: boolean;
  readonly tags: readonly string[];
  readonly updatedAt: string;
}

/** One typed edge in an agent's Zettelkasten memory graph. */
export interface MemoryGraphEdge {
  readonly source: string;
  readonly target: string;
  readonly type: LinkType;
  readonly strength: number;
  readonly createdAt: string;
}

/** Zettelkasten subgraph response for an agent. */
export interface MemoryGraphView {
  readonly agentId: string;
  readonly startId?: string;
  readonly depth: number;
  readonly nodes: readonly MemoryGraphNode[];
  readonly edges: readonly MemoryGraphEdge[];
}

/** Cadence options for Scheduled `Tidy memory` per bot. */
export type TidyCadence = "daily" | "weekly" | "manual";

/** Persisted per-bot Scheduled `Tidy memory` settings. */
export interface MemoryTidySchedule {
  readonly agentId: string;
  readonly enabled: boolean;
  readonly cadence: TidyCadence;
  readonly maxSemanticEntries: number;
  readonly episodicRetentionDays: number;
  readonly scrubPoison: boolean;
  readonly updatedAt: number;
  readonly lastRunAt: number | null;
  readonly lastReport: MemoryTidyReport | null;
}

/** Partial patch accepted by `PUT /api/memory/:agentId/tidy-schedule`. */
export interface MemoryTidySchedulePatch {
  readonly enabled?: boolean;
  readonly cadence?: TidyCadence;
  readonly maxSemanticEntries?: number;
  readonly episodicRetentionDays?: number;
  readonly scrubPoison?: boolean;
}

const VALID_LINK_TYPES: ReadonlySet<string> = new Set([
  "similar",
  "supports",
  "contradicts",
  "elaborates",
  "causes",
  "part-of",
]);

/** Normalize an untrusted link type string into a valid framework `LinkType`. */
export function normalizeLinkType(raw: string | undefined): LinkType {
  if (raw && VALID_LINK_TYPES.has(raw)) return raw as LinkType;
  return "similar";
}

function buildMemoryLayer(agentId: string, dbPath: string) {
  const cfg = { ...defaultMemoryConfig(agentId), dbPath };
  const dbLayer = MemoryDatabaseLive(cfg);
  const semanticLayer = SemanticMemoryServiceLive.pipe(Layer.provide(dbLayer));
  const zettelLayer = ZettelkastenServiceLive.pipe(Layer.provide(dbLayer));
  return Layer.mergeAll(dbLayer, semanticLayer, zettelLayer);
}

async function runWithMemoryLayer<A, E>(
  agentId: string,
  dbPath: string,
  eff: Effect.Effect<A, E, MemoryDatabase | SemanticMemoryService | ZettelkastenService>,
): Promise<A> {
  const layer = buildMemoryLayer(agentId, dbPath);
  return Effect.runPromise(Effect.scoped(eff.pipe(Effect.provide(layer))));
}

/** Set or unset `pinned` on a semantic memory entry via `@reactive-agents/memory`. */
export async function setSemanticPinned(
  dbPath: string,
  agentId: string,
  id: string,
  pinned: boolean,
): Promise<SemanticEntry> {
  const memId = MemoryIdSchema.make(id);
  return runWithMemoryLayer(
    agentId,
    dbPath,
    Effect.gen(function* () {
      const sem = yield* SemanticMemoryService;
      yield* sem.setPinned(memId, pinned);
      return yield* sem.get(memId);
    }),
  );
}

/** List all pinned semantic memory entries for an agent via `@reactive-agents/memory`. */
export async function listPinnedSemantic(
  dbPath: string,
  agentId: string,
): Promise<SemanticEntry[]> {
  return runWithMemoryLayer(
    agentId,
    dbPath,
    Effect.flatMap(SemanticMemoryService, (sem) => sem.listPinned(agentId)),
  );
}

/** Run `@reactive-agents/memory`'s Tier-0 zero-token `tidyMemory` engine directly. */
export async function runAgentTidyMemory(
  dbPath: string,
  agentId: string,
  policy?: MemoryTidyPolicy,
): Promise<MemoryTidyReport> {
  return runWithMemoryLayer(agentId, dbPath, tidyMemory(agentId, policy));
}

interface RawLinkRow {
  readonly source_id: string;
  readonly target_id: string;
  readonly strength: number;
  readonly type: string;
  readonly created_at: string;
}

const iso = (d: Date | string): string =>
  d instanceof Date ? d.toISOString() : new Date(d).toISOString();

/** Read an agent's Zettelkasten graph (nodes + typed edges) using `ZettelkastenService`. */
export async function getMemoryGraph(
  dbPath: string,
  agentId: string,
  opts: { readonly startId?: string; readonly depth?: number } = {},
): Promise<MemoryGraphView> {
  const depth = Math.max(1, Math.min(4, Math.floor(opts.depth ?? 2)));
  const startId = opts.startId?.trim() || undefined;

  return runWithMemoryLayer(
    agentId,
    dbPath,
    Effect.gen(function* () {
      const db = yield* MemoryDatabase;
      const sem = yield* SemanticMemoryService;
      const zettel = yield* ZettelkastenService;

      const allEntries = yield* sem.listByAgent(agentId, 500);
      const entryById = new Map<string, SemanticEntry>(allEntries.map((e) => [e.id, e]));

      let includedIds: Set<string>;
      if (startId) {
        const memId = MemoryIdSchema.make(startId);
        const reached = yield* zettel.traverse(memId, depth);
        includedIds = new Set<string>([startId, ...reached]);
      } else {
        includedIds = new Set<string>(entryById.keys());
      }

      const nodes: MemoryGraphNode[] = [];
      for (const id of includedIds) {
        const e = entryById.get(id);
        if (!e) continue;
        nodes.push({
          id: e.id,
          summary: e.summary,
          content: e.content,
          importance: e.importance,
          pinned: e.pinned ?? false,
          tags: [...e.tags],
          updatedAt: iso(e.updatedAt),
        });
      }

      const rawLinks = yield* db.query<RawLinkRow>(
        `SELECT source_id, target_id, strength, type, created_at
         FROM zettel_links
         ORDER BY strength DESC`,
      );

      const nodeIds = new Set(nodes.map((n) => n.id));
      const edges: MemoryGraphEdge[] = [];
      for (const row of rawLinks) {
        if (nodeIds.has(row.source_id) && nodeIds.has(row.target_id)) {
          edges.push({
            source: row.source_id,
            target: row.target_id,
            type: normalizeLinkType(row.type),
            strength: Number.isFinite(row.strength) ? row.strength : 0.8,
            createdAt: row.created_at,
          });
        }
      }

      return {
        agentId,
        ...(startId ? { startId } : {}),
        depth,
        nodes,
        edges,
      };
    }),
  );
}

/** Add or update a Zettelkasten link between two semantic memory entries. */
export async function addMemoryZettelLink(
  dbPath: string,
  agentId: string,
  input: {
    readonly source: string;
    readonly target: string;
    readonly type?: LinkType;
    readonly strength?: number;
  },
): Promise<MemoryGraphEdge> {
  const type = normalizeLinkType(input.type);
  const strength =
    typeof input.strength === "number" && Number.isFinite(input.strength)
      ? Math.max(0, Math.min(1, input.strength))
      : 0.85;
  const createdAt = new Date();
  await runWithMemoryLayer(
    agentId,
    dbPath,
    Effect.flatMap(ZettelkastenService, (zettel) =>
      zettel.addLink({
        source: MemoryIdSchema.make(input.source),
        target: MemoryIdSchema.make(input.target),
        type,
        strength,
        createdAt,
      }),
    ),
  );
  return {
    source: input.source,
    target: input.target,
    type,
    strength,
    createdAt: createdAt.toISOString(),
  };
}

/** Delete a Zettelkasten link between `source` and `target`. */
export async function deleteMemoryZettelLink(
  dbPath: string,
  agentId: string,
  input: { readonly source: string; readonly target: string },
): Promise<number> {
  return runWithMemoryLayer(
    agentId,
    dbPath,
    Effect.flatMap(MemoryDatabase, (db) =>
      db.exec(
        `DELETE FROM zettel_links
         WHERE (source_id = ? AND target_id = ?)
            OR (source_id = ? AND target_id = ?)`,
        [input.source, input.target, input.target, input.source],
      ),
    ),
  );
}

// ─── Per-bot Scheduled `Tidy memory` settings (persisted in cortex.db) ──────

const TIDY_SCHEDULE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS cortex_memory_tidy_schedules (
    agent_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    cadence TEXT NOT NULL DEFAULT 'daily',
    max_semantic_entries INTEGER NOT NULL DEFAULT 500,
    episodic_retention_days INTEGER NOT NULL DEFAULT 30,
    scrub_poison INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    last_run_at INTEGER,
    last_report_json TEXT
  );
`;

interface TidyScheduleSqlRow {
  readonly agent_id: string;
  readonly enabled: number;
  readonly cadence: string;
  readonly max_semantic_entries: number;
  readonly episodic_retention_days: number;
  readonly scrub_poison: number;
  readonly updated_at: number;
  readonly last_run_at: number | null;
  readonly last_report_json: string | null;
}

function ensureTidyScheduleTable(db: CortexDb): void {
  db.exec(TIDY_SCHEDULE_SCHEMA_SQL);
}

function defaultSchedule(agentId: string): MemoryTidySchedule {
  return {
    agentId,
    enabled: false,
    cadence: "daily",
    maxSemanticEntries: DEFAULT_MEMORY_TIDY_POLICY.maxSemanticEntries ?? 500,
    episodicRetentionDays: DEFAULT_MEMORY_TIDY_POLICY.episodicRetentionDays ?? 30,
    scrubPoison: DEFAULT_MEMORY_TIDY_POLICY.scrubPoison ?? true,
    updatedAt: 0,
    lastRunAt: null,
    lastReport: null,
  };
}

function normalizeCadence(raw: string | undefined): TidyCadence {
  if (raw === "daily" || raw === "weekly" || raw === "manual") return raw;
  return "daily";
}

function rowToSchedule(row: TidyScheduleSqlRow): MemoryTidySchedule {
  let lastReport: MemoryTidyReport | null = null;
  if (row.last_report_json) {
    try {
      lastReport = JSON.parse(row.last_report_json) as MemoryTidyReport;
    } catch {
      lastReport = null;
    }
  }
  return {
    agentId: row.agent_id,
    enabled: row.enabled !== 0,
    cadence: normalizeCadence(row.cadence),
    maxSemanticEntries: row.max_semantic_entries,
    episodicRetentionDays: row.episodic_retention_days,
    scrubPoison: row.scrub_poison !== 0,
    updatedAt: row.updated_at,
    lastRunAt: row.last_run_at,
    lastReport,
  };
}

/** Read a bot's persisted `Tidy memory` schedule (or defaults when unset). */
export function getTidySchedule(db: CortexDb, agentId: string): MemoryTidySchedule {
  ensureTidyScheduleTable(db);
  const row = db
    .prepare(`SELECT * FROM cortex_memory_tidy_schedules WHERE agent_id = ?`)
    .get(agentId) as TidyScheduleSqlRow | null;
  return row ? rowToSchedule(row) : defaultSchedule(agentId);
}

/** Create or update a bot's persisted `Tidy memory` schedule. */
export function upsertTidySchedule(
  db: CortexDb,
  agentId: string,
  patch: MemoryTidySchedulePatch,
): MemoryTidySchedule {
  ensureTidyScheduleTable(db);
  const current = getTidySchedule(db, agentId);
  const next: MemoryTidySchedule = {
    ...current,
    enabled: patch.enabled ?? current.enabled,
    cadence: patch.cadence ? normalizeCadence(patch.cadence) : current.cadence,
    maxSemanticEntries:
      typeof patch.maxSemanticEntries === "number" && Number.isFinite(patch.maxSemanticEntries)
        ? Math.max(10, Math.min(10_000, Math.floor(patch.maxSemanticEntries)))
        : current.maxSemanticEntries,
    episodicRetentionDays:
      typeof patch.episodicRetentionDays === "number" && Number.isFinite(patch.episodicRetentionDays)
        ? Math.max(1, Math.min(3650, Math.floor(patch.episodicRetentionDays)))
        : current.episodicRetentionDays,
    scrubPoison: patch.scrubPoison ?? current.scrubPoison,
    updatedAt: Date.now(),
  };
  db.prepare(
    `INSERT INTO cortex_memory_tidy_schedules
       (agent_id, enabled, cadence, max_semantic_entries, episodic_retention_days, scrub_poison, updated_at, last_run_at, last_report_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(agent_id) DO UPDATE SET
       enabled = excluded.enabled,
       cadence = excluded.cadence,
       max_semantic_entries = excluded.max_semantic_entries,
       episodic_retention_days = excluded.episodic_retention_days,
       scrub_poison = excluded.scrub_poison,
       updated_at = excluded.updated_at`,
  ).run(
    next.agentId,
    next.enabled ? 1 : 0,
    next.cadence,
    next.maxSemanticEntries,
    next.episodicRetentionDays,
    next.scrubPoison ? 1 : 0,
    next.updatedAt,
    next.lastRunAt,
    next.lastReport ? JSON.stringify(next.lastReport) : null,
  );
  return next;
}

/** Record the latest live `tidyMemory` report on the bot's schedule row. */
export function recordTidyScheduleRun(
  db: CortexDb,
  agentId: string,
  report: MemoryTidyReport,
): MemoryTidySchedule {
  ensureTidyScheduleTable(db);
  const current = getTidySchedule(db, agentId);
  const now = Date.now();
  const next: MemoryTidySchedule = {
    ...current,
    updatedAt: current.updatedAt || now,
    lastRunAt: now,
    lastReport: report,
  };
  db.prepare(
    `INSERT INTO cortex_memory_tidy_schedules
       (agent_id, enabled, cadence, max_semantic_entries, episodic_retention_days, scrub_poison, updated_at, last_run_at, last_report_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(agent_id) DO UPDATE SET
       last_run_at = excluded.last_run_at,
       last_report_json = excluded.last_report_json`,
  ).run(
    next.agentId,
    next.enabled ? 1 : 0,
    next.cadence,
    next.maxSemanticEntries,
    next.episodicRetentionDays,
    next.scrubPoison ? 1 : 0,
    next.updatedAt,
    next.lastRunAt,
    JSON.stringify(report),
  );
  return next;
}
