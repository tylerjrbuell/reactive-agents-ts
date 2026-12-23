/**
 * triggers-stats.ts — SQLite telemetry & firing-history queries for Cortex Triggers.
 * Joins `cortex_trigger_firings` with `cortex_runs` for cumulative/24h spend rollups
 * and per-firing run duration/tokens/cost/status.
 */
import type { AutonomicsDb } from "./autonomics.js";
import type { TriggerFiringRecord, TriggerOutcome } from "./triggers-eval.js";

export interface FiringStatsRow {
  readonly trigger_id: string;
  readonly fired_count: number;
  readonly suppressed_count: number;
  readonly last_fired_at: number | null;
  readonly last_outcome: string | null;
  readonly last_run_id: string | null;
  readonly last_cost_usd?: number | null;
  readonly total_tokens_used?: number;
  readonly total_cost_usd?: number;
  readonly spend_24h_usd?: number;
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
  readonly run_status?: string | null;
  readonly run_started_at?: number | null;
  readonly run_completed_at?: number | null;
  readonly run_tokens_used?: number | null;
  readonly run_cost_usd?: number | null;
  readonly run_error_message?: string | null;
  readonly simulated: number;
  readonly created_at: number;
}

export function loadTriggerStatsMap(db: AutonomicsDb, autonomicId?: string): Map<string, FiringStatsRow> {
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
    out.set(r.trigger_id, {
      ...r,
      last_cost_usd: lastCostUsd,
      total_tokens_used: 0,
      total_cost_usd: 0,
      spend_24h_usd: 0,
    });
  }
  try {
    const dayAgo = Date.now() - 86_400_000;
    const spendSql = autonomicId
      ? `SELECT f.trigger_id,
           COALESCE(SUM(r.tokens_used), 0) as total_tokens_used,
           COALESCE(SUM(r.cost_usd), 0) as total_cost_usd,
           COALESCE(SUM(CASE WHEN r.started_at >= ? THEN r.cost_usd ELSE 0 END), 0) as spend_24h_usd
         FROM cortex_trigger_firings f
         INNER JOIN cortex_runs r ON r.run_id = f.run_id
         WHERE f.autonomic_id = ? AND f.simulated = 0
         GROUP BY f.trigger_id`
      : `SELECT f.trigger_id,
           COALESCE(SUM(r.tokens_used), 0) as total_tokens_used,
           COALESCE(SUM(r.cost_usd), 0) as total_cost_usd,
           COALESCE(SUM(CASE WHEN r.started_at >= ? THEN r.cost_usd ELSE 0 END), 0) as spend_24h_usd
         FROM cortex_trigger_firings f
         INNER JOIN cortex_runs r ON r.run_id = f.run_id
         WHERE f.simulated = 0
         GROUP BY f.trigger_id`;
    const spendRows = (
      autonomicId ? db.prepare(spendSql).all(dayAgo, autonomicId) : db.prepare(spendSql).all(dayAgo)
    ) as Array<{
      readonly trigger_id: string;
      readonly total_tokens_used: number;
      readonly total_cost_usd: number;
      readonly spend_24h_usd: number;
    }>;
    for (const s of spendRows) {
      const prev = out.get(s.trigger_id);
      if (prev) {
        out.set(s.trigger_id, {
          ...prev,
          total_tokens_used: Number(s.total_tokens_used) || 0,
          total_cost_usd: Number(s.total_cost_usd) || 0,
          spend_24h_usd: Number(s.spend_24h_usd) || 0,
        });
      }
    }
  } catch { /* cortex_runs may not exist in isolated unit DBs */ }
  return out;
}

export function queryTriggerFirings(
  db: AutonomicsDb,
  filter: { readonly autonomicId?: string; readonly triggerId?: string; readonly limit?: number } = {},
): readonly TriggerFiringRecord[] {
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
      `SELECT f.*, t.name as trigger_name,
         r.status as run_status,
         r.started_at as run_started_at,
         r.completed_at as run_completed_at,
         r.tokens_used as run_tokens_used,
         r.cost_usd as run_cost_usd,
         r.error_message as run_error_message
       FROM cortex_trigger_firings f
       LEFT JOIN cortex_triggers t ON t.trigger_id = f.trigger_id
       LEFT JOIN cortex_runs r ON r.run_id = f.run_id
       ${where}
       ORDER BY f.created_at DESC
       LIMIT ?`,
    )
    .all(...params, limit) as FiringDbRow[];

  return rows.map((r) => {
    const durationMs =
      typeof r.run_started_at === "number" && typeof r.run_completed_at === "number"
        ? Math.max(0, r.run_completed_at - r.run_started_at)
        : null;
    return {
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
      ...(r.run_status !== undefined ? { runStatus: r.run_status } : {}),
      ...(durationMs !== null ? { durationMs } : {}),
      ...(r.run_tokens_used !== undefined ? { tokensUsed: r.run_tokens_used } : {}),
      ...(r.run_cost_usd !== undefined ? { costUsd: r.run_cost_usd } : {}),
      ...(r.run_error_message !== undefined ? { errorMessage: r.run_error_message } : {}),
      simulated: r.simulated === 1,
      createdAt: r.created_at,
    };
  });
}
