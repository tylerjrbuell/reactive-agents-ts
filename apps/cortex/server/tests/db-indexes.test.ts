import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";

function planDetails(db: Database, sql: string): string[] {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>;
  return rows.map((r) => r.detail);
}

describe("cortex DB secondary indexes", () => {
  it("creates idempotent indexes for run_id, session_id, type, started_at, and lineage_of", () => {
    const db = new Database(":memory:");
    applySchema(db);
    // Calling applySchema twice must stay idempotent.
    applySchema(db);

    const indexes = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
    ).map((r) => r.name);

    expect(indexes).toContain("idx_events_run_id");
    expect(indexes).toContain("idx_events_session_id");
    expect(indexes).toContain("idx_events_type");
    expect(indexes).toContain("idx_runs_started");
    expect(indexes).toContain("idx_cortex_runs_lineage_of");

    const plans = {
      eventsByRunId: planDetails(db, "SELECT seq, type, payload FROM cortex_events WHERE run_id = ?"),
      eventsBySessionId: planDetails(db, "SELECT run_id FROM cortex_events WHERE session_id = ?"),
      eventsByType: planDetails(
        db,
        "SELECT ts, payload FROM cortex_events WHERE type = 'ToolCallCompleted' AND json_extract(payload, '$.toolName') = ?",
      ),
      runsByStartedAt: planDetails(
        db,
        "SELECT cost_usd, cost_complete FROM cortex_runs WHERE started_at >= ? ORDER BY started_at DESC LIMIT ?",
      ),
      runsByLineageOf: planDetails(
        db,
        "SELECT run_id, started_at, status FROM cortex_runs WHERE lineage_of = ? ORDER BY started_at DESC LIMIT 200",
      ),
    };

    for (const [label, details] of Object.entries(plans)) {
      const joined = details.join(" | ");
      expect({ label, joined }).toEqual({
        label,
        joined: expect.stringContaining("SEARCH"),
      });
      expect(joined).not.toMatch(/\bSCAN\b/);
    }
    expect(plans.eventsByRunId.join(" ")).toContain("idx_events_run_id");
    expect(plans.eventsBySessionId.join(" ")).toContain("idx_events_session_id");
    expect(plans.eventsByType.join(" ")).toContain("idx_events_type");
    expect(plans.runsByStartedAt.join(" ")).toContain("idx_runs_started");
    expect(plans.runsByLineageOf.join(" ")).toContain("idx_cortex_runs_lineage_of");
  });
});
