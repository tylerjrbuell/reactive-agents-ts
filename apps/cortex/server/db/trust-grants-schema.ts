/**
 * SQLite schema & idempotent migrations for scoped TrustGrants, MCP tool
 * annotations (`cortex_mcp_cached_tools.annotations_json`), and structured
 * approval metadata (`chat_pending_approvals.meta_json`).
 */
import type { CortexDb } from "./toolset-queries.js";

function ensureColumn(db: CortexDb, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/** Apply the `cortex_trust_grants` table and additive Wave B column migrations. */
export function applyTrustGrantsSchema(db: CortexDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cortex_trust_grants (
      id               TEXT    PRIMARY KEY,
      scope            TEXT    NOT NULL,
      scope_owner_id   TEXT    NOT NULL,
      workspace_root   TEXT    NOT NULL DEFAULT '',
      target           TEXT    NOT NULL,
      effect_ceiling   TEXT,
      annotations_hash TEXT,
      mcp_trust_mode   TEXT,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER,
      expires_at       INTEGER,
      max_calls        INTEGER,
      max_cost         REAL,
      calls_used       INTEGER NOT NULL DEFAULT 0,
      cost_used        REAL    NOT NULL DEFAULT 0,
      revoked_at       INTEGER,
      reason           TEXT,
      UNIQUE(scope, scope_owner_id, workspace_root, target)
    );

    CREATE INDEX IF NOT EXISTS idx_trust_grants_scope
      ON cortex_trust_grants(scope, scope_owner_id, workspace_root);

    CREATE INDEX IF NOT EXISTS idx_trust_grants_target
      ON cortex_trust_grants(target);
  `);

  ensureColumn(db, "cortex_mcp_cached_tools", "annotations_json", "TEXT");
  ensureColumn(db, "chat_pending_approvals", "meta_json", "TEXT");
}
