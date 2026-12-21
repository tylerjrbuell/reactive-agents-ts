import { Effect, Context, Layer } from "effect";
import { Database } from "@reactive-agents/runtime-shim";
import { DatabaseError } from "./errors.js";
import type { MemoryConfig } from "./types.js";
import { migrateProvenanceColumns } from "./provenance-migration.js";
import { MEMORY_DIR_MODE, MEMORY_FILE_MODE } from "./path-safety.js";
import * as fs from "node:fs";
import * as path from "node:path";

// ─── Service Interface (extracted to break circular reference) ───

export interface MemoryDatabaseService {
  /** Execute a query with parameters. Returns rows. */
  readonly query: <T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ) => Effect.Effect<T[], DatabaseError>;

  /** Execute a statement (INSERT/UPDATE/DELETE). Returns changes count. */
  readonly exec: (
    sql: string,
    params?: readonly unknown[],
  ) => Effect.Effect<number, DatabaseError>;

  /** Execute multiple statements in a transaction. */
  readonly transaction: <T>(
    fn: (db: MemoryDatabaseService) => Effect.Effect<T, DatabaseError>,
  ) => Effect.Effect<T, DatabaseError>;

  /** Close the database connection. */
  readonly close: () => Effect.Effect<void, never>;

  /**
   * Whether FTS5 virtual tables are available.
   * False on Node's built-in sqlite (no FTS5 extension).
   * When false, search falls back to LIKE queries.
   */
  readonly hasFTS5: boolean;

  /**
   * Whether the optional sqlite-vec (`vec0`) virtual table module is available
   * on this SQLite handle. False on default slim installs without sqlite-vec.
   * When false, vector search falls back to bounded pure-JS cosine similarity.
   */
  readonly hasVec0: boolean;
}

// ─── Service Tag ───

export class MemoryDatabase extends Context.Tag("MemoryDatabase")<
  MemoryDatabase,
  MemoryDatabaseService
>() {}

// ─── Schema SQL ───

/** Core tables and indexes (always executed, no FTS5 dependency). */
const SCHEMA_CORE_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS semantic_memory (
    id          TEXT PRIMARY KEY,
    agent_id    TEXT NOT NULL,
    content     TEXT NOT NULL,
    summary     TEXT NOT NULL,
    importance  REAL NOT NULL DEFAULT 0.5,
    verified    INTEGER NOT NULL DEFAULT 0,
    pinned      INTEGER NOT NULL DEFAULT 0,
    tags        TEXT NOT NULL DEFAULT '[]',
    embedding   BLOB,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    access_count INTEGER NOT NULL DEFAULT 0,
    last_accessed_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_semantic_agent_importance ON semantic_memory(agent_id, importance DESC);

  CREATE TABLE IF NOT EXISTS episodic_log (
    id          TEXT PRIMARY KEY,
    agent_id    TEXT NOT NULL,
    date        TEXT NOT NULL,
    content     TEXT NOT NULL,
    task_id     TEXT,
    event_type  TEXT NOT NULL,
    cost        REAL,
    duration    REAL,
    metadata    TEXT DEFAULT '{}',
    created_at  TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_episodic_agent_date ON episodic_log(agent_id, date);
  CREATE INDEX IF NOT EXISTS idx_episodic_agent_created ON episodic_log(agent_id, created_at);

  CREATE TABLE IF NOT EXISTS session_snapshots (
    id          TEXT PRIMARY KEY,
    agent_id    TEXT NOT NULL,
    messages    TEXT NOT NULL,
    summary     TEXT NOT NULL,
    key_decisions TEXT NOT NULL DEFAULT '[]',
    task_ids    TEXT NOT NULL DEFAULT '[]',
    started_at  TEXT NOT NULL,
    ended_at    TEXT NOT NULL,
    total_cost  REAL NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_snapshots_agent_ended ON session_snapshots(agent_id, ended_at DESC);

  CREATE TABLE IF NOT EXISTS procedural_memory (
    id          TEXT PRIMARY KEY,
    agent_id    TEXT NOT NULL,
    name        TEXT NOT NULL,
    description TEXT NOT NULL,
    pattern     TEXT NOT NULL,
    success_rate REAL NOT NULL DEFAULT 0,
    use_count   INTEGER NOT NULL DEFAULT 0,
    tags        TEXT NOT NULL DEFAULT '[]',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_procedural_agent ON procedural_memory(agent_id);

  CREATE TABLE IF NOT EXISTS zettel_links (
    source_id   TEXT NOT NULL,
    target_id   TEXT NOT NULL,
    strength    REAL NOT NULL DEFAULT 0,
    type        TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    PRIMARY KEY (source_id, target_id)
  );

  -- getLinks() queries WHERE source_id=? OR target_id=?; the PK only
  -- serves the source_id side, so target_id lookups full-scan without this.
  CREATE INDEX IF NOT EXISTS idx_zettel_target ON zettel_links(target_id);

  -- Plan persistence tables
  CREATE TABLE IF NOT EXISTS plans (
    id          TEXT PRIMARY KEY,
    task_id     TEXT NOT NULL,
    agent_id    TEXT NOT NULL,
    goal        TEXT NOT NULL,
    mode        TEXT NOT NULL DEFAULT 'linear',
    status      TEXT NOT NULL DEFAULT 'active',
    version     INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    total_tokens INTEGER DEFAULT 0,
    total_cost  REAL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_plans_agent_status ON plans(agent_id, status);
  CREATE INDEX IF NOT EXISTS idx_plans_task ON plans(task_id);

  CREATE TABLE IF NOT EXISTS plan_steps (
    id          TEXT PRIMARY KEY,
    plan_id     TEXT NOT NULL REFERENCES plans(id),
    seq         INTEGER NOT NULL,
    title       TEXT NOT NULL,
    instruction TEXT NOT NULL,
    type        TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending',
    tool_name   TEXT,
    tool_args   TEXT,
    tool_hints  TEXT,
    depends_on  TEXT,
    result      TEXT,
    error       TEXT,
    retries     INTEGER DEFAULT 0,
    tokens_used INTEGER DEFAULT 0,
    started_at  TEXT,
    completed_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_plan_steps_plan ON plan_steps(plan_id, seq);

  -- Skills (Living Intelligence System)
  CREATE TABLE IF NOT EXISTS skills (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    agent_id    TEXT NOT NULL,
    source      TEXT NOT NULL DEFAULT 'learned',
    instructions TEXT NOT NULL DEFAULT '',
    version     INTEGER NOT NULL DEFAULT 1,
    config      TEXT NOT NULL DEFAULT '{}',
    evolution_mode TEXT NOT NULL DEFAULT 'auto',
    confidence  TEXT NOT NULL DEFAULT 'tentative',
    success_rate REAL NOT NULL DEFAULT 0,
    use_count   INTEGER NOT NULL DEFAULT 0,
    refinement_count INTEGER NOT NULL DEFAULT 0,
    task_categories TEXT NOT NULL DEFAULT '[]',
    model_affinities TEXT NOT NULL DEFAULT '[]',
    base        TEXT,
    avg_post_activation_entropy_delta REAL NOT NULL DEFAULT 0,
    avg_convergence_iteration REAL NOT NULL DEFAULT 0,
    convergence_speed_trend TEXT NOT NULL DEFAULT '[]',
    conflicts_with TEXT NOT NULL DEFAULT '[]',
    content_variants TEXT NOT NULL DEFAULT '{}',
    last_activated_at TEXT,
    last_refined_at TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_skills_agent ON skills(agent_id);
  CREATE INDEX IF NOT EXISTS idx_skills_name ON skills(agent_id, name);

  CREATE TABLE IF NOT EXISTS skill_versions (
    id          TEXT PRIMARY KEY,
    skill_id    TEXT NOT NULL,
    version     INTEGER NOT NULL,
    instructions TEXT NOT NULL DEFAULT '',
    config      TEXT NOT NULL DEFAULT '{}',
    refined_at  TEXT NOT NULL,
    success_rate_at_refinement REAL NOT NULL DEFAULT 0,
    use_count_at_refinement INTEGER,
    status      TEXT NOT NULL DEFAULT 'active',
    FOREIGN KEY (skill_id) REFERENCES skills(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_skill_versions_skill ON skill_versions(skill_id);
`;

/**
 * FTS5 virtual tables and sync triggers.
 * Executed separately so failures can be caught without aborting core migration.
 * Not available on Node's built-in sqlite (no FTS5 extension).
 */
const SCHEMA_FTS5_SQL = `
  -- FTS5 virtual table for full-text search (Tier 1 semantic search)
  CREATE VIRTUAL TABLE IF NOT EXISTS semantic_fts USING fts5(
    id UNINDEXED,
    content,
    tags,
    content='semantic_memory',
    content_rowid='rowid'
  );

  -- FTS5 for episodic log
  CREATE VIRTUAL TABLE IF NOT EXISTS episodic_fts USING fts5(
    id UNINDEXED,
    content,
    content='episodic_log',
    content_rowid='rowid'
  );

  -- Triggers to keep FTS5 in sync
  CREATE TRIGGER IF NOT EXISTS semantic_fts_insert
    AFTER INSERT ON semantic_memory BEGIN
      INSERT INTO semantic_fts(rowid, id, content, tags)
      VALUES (new.rowid, new.id, new.content, new.tags);
    END;

  CREATE TRIGGER IF NOT EXISTS semantic_fts_delete
    AFTER DELETE ON semantic_memory BEGIN
      INSERT INTO semantic_fts(semantic_fts, rowid, id, content, tags)
      VALUES ('delete', old.rowid, old.id, old.content, old.tags);
    END;

  CREATE TRIGGER IF NOT EXISTS semantic_fts_update
    AFTER UPDATE ON semantic_memory BEGIN
      INSERT INTO semantic_fts(semantic_fts, rowid, id, content, tags)
      VALUES ('delete', old.rowid, old.id, old.content, old.tags);
      INSERT INTO semantic_fts(rowid, id, content, tags)
      VALUES (new.rowid, new.id, new.content, new.tags);
    END;

  CREATE TRIGGER IF NOT EXISTS episodic_fts_insert
    AFTER INSERT ON episodic_log BEGIN
      INSERT INTO episodic_fts(rowid, id, content)
      VALUES (new.rowid, new.id, new.content);
    END;

  CREATE TRIGGER IF NOT EXISTS episodic_fts_delete
    AFTER DELETE ON episodic_log BEGIN
      INSERT INTO episodic_fts(episodic_fts, rowid, id, content)
      VALUES ('delete', old.rowid, old.id, old.content);
    END;

  CREATE TRIGGER IF NOT EXISTS episodic_fts_update
    AFTER UPDATE ON episodic_log BEGIN
      INSERT INTO episodic_fts(episodic_fts, rowid, id, content)
      VALUES ('delete', old.rowid, old.id, old.content);
      INSERT INTO episodic_fts(rowid, id, content)
      VALUES (new.rowid, new.id, new.content);
    END;
`;

// ─── Live Implementation ───

export const MemoryDatabaseLive = (config: MemoryConfig) =>
  Layer.scoped(
    MemoryDatabase,
    Effect.gen(function* () {
      // Ensure directory exists
      const dbDir = path.dirname(config.dbPath);
      yield* Effect.sync(() => {
        if (!fs.existsSync(dbDir)) {
          fs.mkdirSync(dbDir, { recursive: true, mode: MEMORY_DIR_MODE });
        }
      });

      // Open SQLite connection
      const db = yield* Effect.try({
        try: () => new Database(config.dbPath, { create: true }),
        catch: (e) =>
          new DatabaseError({
            message: `Failed to open database: ${e}`,
            operation: "migrate",
            cause: e,
          }),
      });

      // Owner-only db file (SQLite derives -wal/-shm modes from it).
      if (config.dbPath !== ":memory:") {
        yield* Effect.sync(() => {
          try {
            fs.chmodSync(config.dbPath, MEMORY_FILE_MODE);
          } catch {
            // best-effort: non-POSIX filesystems may reject chmod
          }
        });
      }

      // Run core schema migrations (always required)
      yield* Effect.try({
        try: () => db.exec(SCHEMA_CORE_SQL),
        catch: (e) =>
          new DatabaseError({
            message: `Schema migration failed: ${e}`,
            operation: "migrate",
            cause: e,
          }),
      });

      // Provenance columns (task_id/run_id) — idempotent ALTER for older DBs
      yield* Effect.try({
        try: () => migrateProvenanceColumns(db),
        catch: (e) =>
          new DatabaseError({
            message: `Provenance migration failed: ${e}`,
            operation: "migrate",
            cause: e,
          }),
      });

      // Pinned core column on semantic_memory — idempotent ALTER for older DBs
      yield* Effect.try({
        try: () => {
          const cols = db.prepare("PRAGMA table_info(semantic_memory)").all() as Array<{
            name?: string;
          }>;
          if (!cols.some((c) => c.name === "pinned")) {
            db.exec(
              "ALTER TABLE semantic_memory ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
            );
          }
          db.exec(
            "CREATE INDEX IF NOT EXISTS idx_semantic_agent_pinned ON semantic_memory(agent_id, pinned, importance DESC, updated_at DESC)",
          );
        },
        catch: (e) =>
          new DatabaseError({
            message: `Pinned column migration failed: ${e}`,
            operation: "migrate",
            cause: e,
          }),
      });

      // Attempt FTS5 virtual tables + triggers (optional — unavailable on node:sqlite)
      const fts5Available = yield* Effect.sync(() => {
        try {
          db.exec(SCHEMA_FTS5_SQL);
          return true;
        } catch (err) {
          if (String(err).includes("fts5")) {
            console.warn(
              "[memory] FTS5 unavailable (node:sqlite lacks the fts5 extension). " +
                "Falling back to LIKE-based search. Full-text ranking and triggers disabled.",
            );
            return false;
          }
          throw err;
        }
      });

      // Probe optional sqlite-vec (vec0) virtual table support without throwing
      // on default slim installs where sqlite-vec is not loaded.
      const vec0Available = yield* Effect.sync(() => {
        try {
          db.exec("CREATE VIRTUAL TABLE temp.__ra_vec0_probe USING vec0(embedding float[1])");
          db.exec("DROP TABLE IF EXISTS temp.__ra_vec0_probe");
          return true;
        } catch {
          return false;
        }
      });

      // Register finalizer to close DB cleanly
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            db.close();
          } catch {
            /* ignore */
          }
        }),
      );

      const service: MemoryDatabaseService = {
        hasFTS5: fts5Available,
        hasVec0: vec0Available,

        query: <T>(sql: string, params: readonly unknown[] = []) =>
          Effect.try({
            try: () => {
              const stmt = db.prepare(sql);
              return stmt.all(...[...params]) as T[];
            },
            catch: (e) =>
              new DatabaseError({
                message: `Query failed: ${e}\nSQL: ${sql}`,
                operation: "read",
                cause: e,
              }),
          }),

        exec: (sql: string, params: readonly unknown[] = []) =>
          Effect.try({
            try: () => {
              const stmt = db.prepare(sql);
              const result = stmt.run(...[...params]);
              return result.changes;
            },
            catch: (e) =>
              new DatabaseError({
                message: `Exec failed: ${e}\nSQL: ${sql}`,
                operation: "write",
                cause: e,
              }),
          }),

        transaction: <T>(fn: (db: MemoryDatabaseService) => Effect.Effect<T, DatabaseError>) =>
          Effect.gen(function* () {
            let result: unknown;
            yield* Effect.try({
              try: () => {
                const txn = db.transaction(() => {
                  result = Effect.runSync(fn(service));
                });
                txn();
              },
              catch: (e) =>
                new DatabaseError({
                  message: `Transaction failed: ${e}`,
                  operation: "write",
                  cause: e,
                }),
            });
            return result as T;
          }),

        close: () =>
          Effect.sync(() => {
            try {
              db.close();
            } catch {
              /* ignore */
            }
          }),
      };

      return service;
    }),
  );
