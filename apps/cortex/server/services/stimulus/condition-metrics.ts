/**
 * Deterministic SQLite metric evaluator for `condition` (`metric`) Reflexes.
 * Extracted from `reflex-supervisor.ts` to keep each module focused and under the LOC ceiling.
 */
import type { AutonomicsDb } from "../autonomics.js";
import type { ConditionMetric } from "../triggers-eval.js";

/**
 * Compute a deterministic metric value for an Autonomic from Cortex SQLite tables
 * (`cortex_runs` and `cortex_decision_gates`). Returns `0` when no matching rows exist.
 */
export function computeConditionMetricValue(
  db: AutonomicsDb,
  autonomicId: string,
  metric: ConditionMetric,
  windowMinutes: number,
  nowMs: number,
): number {
  const sinceMs = nowMs - Math.max(1, windowMinutes) * 60_000;
  try {
    if (metric === "consecutive_failures") {
      const rows = db
        .prepare(
          "SELECT status FROM cortex_runs WHERE agent_id = ? ORDER BY started_at DESC LIMIT 50",
        )
        .all(autonomicId) as Array<{ status: string }>;
      let streak = 0;
      for (const r of rows) {
        if (r.status === "failed" || r.status === "error") streak += 1;
        else break;
      }
      return streak;
    }
    if (metric === "failure_rate") {
      const rows = db
        .prepare(
          "SELECT status FROM cortex_runs WHERE agent_id = ? AND started_at >= ?",
        )
        .all(autonomicId, sinceMs) as Array<{ status: string }>;
      if (rows.length === 0) return 0;
      const failed = rows.filter((r) => r.status === "failed" || r.status === "error").length;
      return failed / rows.length;
    }
    if (metric === "spend_usd") {
      const row = db
        .prepare(
          "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM cortex_runs WHERE agent_id = ? AND started_at >= ?",
        )
        .get(autonomicId, sinceMs) as { total: number | null } | null;
      return typeof row?.total === "number" && Number.isFinite(row.total) ? row.total : 0;
    }
    if (metric === "stale_wait_minutes") {
      const row = db
        .prepare(
          "SELECT MIN(created_at) AS oldest FROM cortex_decision_gates WHERE autonomic_id = ? AND status = 'pending'",
        )
        .get(autonomicId) as { oldest: number | null } | null;
      if (!row?.oldest || !Number.isFinite(row.oldest)) return 0;
      return Math.max(0, (nowMs - row.oldest) / 60_000);
    }
  } catch {
    return 0;
  }
  return 0;
}
