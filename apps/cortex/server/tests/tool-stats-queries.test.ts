// Run: bun run repo test apps/cortex/server/tests/tool-stats-queries.test.ts
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { rollupToolUsageFromEvents } from "../db/tool-stats-queries.js";

describe("rollupToolUsageFromEvents", () => {
  test("ignores replaced ToolCallCompleted events so they do not inflate calls or failures", () => {
    const db = new Database(":memory:");
    try {
      applySchema(db);
      const insert = db.prepare(
        `INSERT INTO cortex_events (agent_id, run_id, ts, type, payload) VALUES (?, ?, ?, 'ToolCallCompleted', ?)`,
      );
      insert.run("a1", "r1", 1000, JSON.stringify({ toolName: "crypto-price", success: false, replaced: "tool-policy", durationMs: 0 }));
      insert.run("a1", "r1", 2000, JSON.stringify({ toolName: "crypto-price", success: true, durationMs: 200 }));
      insert.run("a1", "r1", 3000, JSON.stringify({ toolName: "crypto-price", success: false, durationMs: 100 }));

      const rollup = rollupToolUsageFromEvents(db, "crypto-price");
      expect(rollup).toEqual({
        callCount: 2,
        successCount: 1,
        avgDurationMs: 150,
        lastUsedAt: 3000,
      });
    } finally {
      db.close();
    }
  }, 15000);

  test("returns zero counts when only replaced calls exist for a tool", () => {
    const db = new Database(":memory:");
    try {
      applySchema(db);
      db.prepare(
        `INSERT INTO cortex_events (agent_id, run_id, ts, type, payload) VALUES (?, ?, ?, 'ToolCallCompleted', ?)`,
      ).run("a1", "r1", 1000, JSON.stringify({ toolName: "todo", success: false, replaced: "tool-policy", durationMs: 0 }));

      expect(rollupToolUsageFromEvents(db, "todo")).toEqual({
        callCount: 0,
        successCount: 0,
        avgDurationMs: null,
        lastUsedAt: null,
      });
    } finally {
      db.close();
    }
  }, 15000);
});
