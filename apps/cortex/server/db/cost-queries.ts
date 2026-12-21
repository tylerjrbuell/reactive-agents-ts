import type { CortexDb as Database } from "./toolset-queries.js";
import type { CostRunRow, RawCostEvent } from "../services/cost-rollup.js";

interface RunSqlRow {
  runId: string;
  agentId: string;
  startedAt: number;
  costUsd: number;
  costComplete: number;
  tokensUsed: number;
  provider: string | null;
  model: string | null;
}

const toRun = (r: RunSqlRow): CostRunRow => ({ ...r, costComplete: r.costComplete !== 0 });

/** Columns every cost query selects from a run. */
const RUN_COLS = `run_id AS runId, agent_id AS agentId, started_at AS startedAt, cost_usd AS costUsd,
  cost_complete AS costComplete, tokens_used AS tokensUsed, provider, model`;

/**
 * Runs started at or after `sinceMs` (newest first), at most `limit`, optionally
 * one agent's. `idx_runs_started` / `idx_runs_agent` bound the scan.
 */
export function getCostRuns(db: Database, sinceMs: number, limit: number, agentId?: string): CostRunRow[] {
  const rows = agentId
    ? db
        .prepare(`SELECT ${RUN_COLS} FROM cortex_runs WHERE started_at >= ? AND agent_id = ? ORDER BY started_at DESC LIMIT ?`)
        .all(sinceMs, agentId, limit)
    : db.prepare(`SELECT ${RUN_COLS} FROM cortex_runs WHERE started_at >= ? ORDER BY started_at DESC LIMIT ?`).all(sinceMs, limit);
  return (rows as RunSqlRow[]).map(toRun);
}

/** One run by id, or null. */
export function getCostRun(db: Database, runId: string): CostRunRow | null {
  const row = db.prepare(`SELECT ${RUN_COLS} FROM cortex_runs WHERE run_id = ?`).get(runId) as RunSqlRow | null;
  return row ? toRun(row) : null;
}

/**
 * The cost-bearing events (`LLMExchangeEmitted`, `LLMRequestCompleted`) of the
 * given runs, fields read in SQL so large exchange payloads are not parsed in JS.
 * Each run's events come through `idx_events_agent_run`.
 */
export function getCostEvents(db: Database, runs: readonly CostRunRow[]): RawCostEvent[] {
  const stmt = db.prepare(
    `SELECT run_id AS runId, type,
       json_extract(payload, '$.purpose') AS purpose,
       json_extract(payload, '$.provider') AS provider,
       json_extract(payload, '$.model') AS model,
       COALESCE(json_extract(payload, '$.response.tokensIn'), json_extract(payload, '$.tokensIn')) AS tokensIn,
       COALESCE(json_extract(payload, '$.response.tokensOut'), json_extract(payload, '$.tokensOut')) AS tokensOut,
       json_extract(payload, '$.tokensUsed') AS tokensTotal,
       COALESCE(json_extract(payload, '$.response.cacheReadTokensIn'), json_extract(payload, '$.cacheReadTokensIn')) AS cacheReadTokens,
       COALESCE(json_extract(payload, '$.response.cacheCreationTokensIn'), json_extract(payload, '$.cacheCreationTokensIn')) AS cacheWriteTokens,
       COALESCE(json_extract(payload, '$.response.costUsd'), json_extract(payload, '$.estimatedCost')) AS costUsd,
       json_extract(payload, '$.priceSource') AS priceSource
     FROM cortex_events
     WHERE agent_id = ? AND run_id = ? AND type IN ('LLMExchangeEmitted', 'LLMRequestCompleted')
     ORDER BY seq ASC`,
  );
  return runs.flatMap((r) => stmt.all(r.agentId, r.runId) as RawCostEvent[]);
}
