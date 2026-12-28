/**
 * run-store-schema.ts — SQLite schema initialization and additive column
 * migrations for `RunStoreLive` (extracted from `run-store.ts` to keep that
 * module below the 1,000-LOC ceiling).
 */
import { Database, type DatabaseLike } from "@reactive-agents/runtime-shim";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { initRunLedgerFactsSchema } from "./run-ledger-facts.js";
import { initDurableWaitSchema } from "./wait-service.js";
import { initSessionEntrySchema } from "./session-entry-store.js";

/** Open the SQLite file at `dbPath` and create/migrate the RunStore schema idempotently. */
export function openRunStoreDb(dbPath: string): DatabaseLike {
  // Ensure the parent dir exists before opening. The write path (execute-stream)
  // mkdirs, but the READ path (listRuns / listPendingApprovals / resumeRun /
  // approveRun) opens the same db on a fresh agent that has never persisted a
  // run — without this, SQLite fails with "unable to open database file".
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new Database(dbPath);
  if (dbPath !== ":memory:") {
    try {
      chmodSync(dbPath, 0o600); // run state holds task text + checkpoints: owner-only
    } catch {
      // best effort: filesystems without POSIX modes (e.g. Windows) ignore chmod
    }
  }
  db.exec(
    `CREATE TABLE IF NOT EXISTS runs (
        run_id      TEXT PRIMARY KEY,
        agent_id    TEXT NOT NULL,
        task        TEXT NOT NULL,
        status      TEXT NOT NULL,
        config_hash TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      )`,
  );
  // Additive columns on `runs` — guarded ALTER so pre-existing DBs pick them
  // up idempotently on open without breaking legacy rows.
  const runsCols = db
    .query("PRAGMA table_info(runs)")
    .all()
    .map((c) => (c as { name: string }).name);
  if (!runsCols.includes("user_id")) {
    db.exec("ALTER TABLE runs ADD COLUMN user_id TEXT");
  }
  if (!runsCols.includes("org_id")) {
    db.exec("ALTER TABLE runs ADD COLUMN org_id TEXT");
  }
  if (!runsCols.includes("forked_from")) {
    db.exec("ALTER TABLE runs ADD COLUMN forked_from TEXT");
  }
  if (!runsCols.includes("forked_at_iteration")) {
    db.exec("ALTER TABLE runs ADD COLUMN forked_at_iteration INTEGER");
  }
  if (!runsCols.includes("continued_from")) {
    db.exec("ALTER TABLE runs ADD COLUMN continued_from TEXT");
  }
  if (!runsCols.includes("workspace")) {
    db.exec("ALTER TABLE runs ADD COLUMN workspace TEXT");
  }
  if (!runsCols.includes("model_override")) {
    db.exec("ALTER TABLE runs ADD COLUMN model_override TEXT");
  }
  if (!runsCols.includes("loop_stop_json")) {
    db.exec("ALTER TABLE runs ADD COLUMN loop_stop_json TEXT");
  }
  if (!runsCols.includes("tool_posture")) {
    db.exec("ALTER TABLE runs ADD COLUMN tool_posture TEXT");
  }
  if (!runsCols.includes("origin")) {
    db.exec("ALTER TABLE runs ADD COLUMN origin TEXT");
  }
  db.exec(
    `CREATE TABLE IF NOT EXISTS run_checkpoints (
        run_id     TEXT NOT NULL,
        iteration  INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, iteration)
      )`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS run_approvals (
        run_id     TEXT NOT NULL,
        gate_id    TEXT NOT NULL,
        tool_name  TEXT NOT NULL,
        args_json  TEXT NOT NULL,
        status     TEXT NOT NULL,
        reason     TEXT,
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        PRIMARY KEY (run_id, gate_id)
      )`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS run_events (
        run_id     TEXT NOT NULL,
        seq        INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, seq)
      )`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS run_interactions (
        run_id        TEXT NOT NULL,
        interaction_id TEXT NOT NULL,
        kind          TEXT NOT NULL,
        schema_json   TEXT NOT NULL,
        prompt        TEXT NOT NULL,
        status        TEXT NOT NULL,
        value_json    TEXT,
        created_at    INTEGER NOT NULL,
        decided_at    INTEGER,
        PRIMARY KEY (run_id, interaction_id)
      )`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS run_effects (
        run_id         TEXT NOT NULL,
        effect_id      TEXT NOT NULL,
        tool_name      TEXT NOT NULL,
        tool_call_id   TEXT NOT NULL,
        iteration      INTEGER NOT NULL,
        args_json      TEXT NOT NULL,
        status         TEXT NOT NULL,
        result_content TEXT,
        error_text     TEXT,
        created_at     INTEGER NOT NULL,
        committed_at   INTEGER,
        PRIMARY KEY (run_id, effect_id)
      )`,
  );
  const effectCols = db
    .query("PRAGMA table_info(run_effects)")
    .all()
    .map((c) => (c as { name: string }).name);
  if (!effectCols.includes("interrupt_kind")) {
    db.exec("ALTER TABLE run_effects ADD COLUMN interrupt_kind TEXT");
  }
  initRunLedgerFactsSchema(db);
  initDurableWaitSchema(db);
  initSessionEntrySchema(db);
  return db;
}
