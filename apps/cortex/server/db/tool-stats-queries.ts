import type { Database } from "bun:sqlite";

export type ToolUsageRollup = {
  callCount: number;
  successCount: number;
  avgDurationMs: number | null;
  lastUsedAt: number | null;
};

/**
 * Aggregate ToolCallCompleted rows from persisted ingest (`cortex_events`).
 */
export function rollupToolUsageFromEvents(db: Database, toolName: string): ToolUsageRollup {
  const rows = db
    .prepare(
      `SELECT ts, payload FROM cortex_events WHERE type = 'ToolCallCompleted' AND json_extract(payload, '$.toolName') = ?`,
    )
    .all(toolName) as Array<{ ts: number; payload: string }>;

  if (rows.length === 0) {
    return { callCount: 0, successCount: 0, avgDurationMs: null, lastUsedAt: null };
  }

  let callCount = 0;
  let successCount = 0;
  let durSum = 0;
  let durN = 0;
  let lastUsedAt: number | null = null;

  for (const { ts, payload } of rows) {
    try {
      const p = JSON.parse(payload) as {
        success?: boolean;
        durationMs?: number;
        replaced?: unknown;
      };
      // Ontology (replaced call): a harness-replaced call never ran the tool and must not count as a call or failure.
      if (typeof p.replaced === "string" && p.replaced.length > 0) continue;
      callCount++;
      if (p.success === true) successCount++;
      if (typeof p.durationMs === "number" && Number.isFinite(p.durationMs)) {
        durSum += p.durationMs;
        durN++;
      }
      if (typeof ts === "number" && Number.isFinite(ts) && (lastUsedAt === null || ts > lastUsedAt)) {
        lastUsedAt = ts;
      }
    } catch {
      /* skip malformed */
    }
  }

  return {
    callCount,
    successCount,
    avgDurationMs: durN > 0 ? Math.round(durSum / durN) : null,
    lastUsedAt,
  };
}
