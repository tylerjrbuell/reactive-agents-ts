/**
 * Budget work that follows an ingested agent event (`ingest-service.ts` calls {@link budgetAlertsAfter}
 * once per event and broadcasts what it returns on the desk channel):
 *
 * - after a model call or a run's end, record the first `warn` / `exceeded` crossing of each `day` and
 *   `month` budget (`budget-alerts.ts`);
 * - when a run ends because the framework's budget stopped it (`AgentCompleted.terminationReason:
 *   "budget_exceeded"`), record that against the run, so its header can say "Stopped by budget".
 *
 * Never throws: a budget fault must not lose an event.
 */
import type { AgentEvent } from "@reactive-agents/core";
import type { CortexDb } from "../db/toolset-queries.js";
import type { BudgetEventRow } from "../db/budget-queries.js";
import { listBudgets } from "../db/budget-queries.js";
import { evaluateAlerts, recordRunStopped } from "./budget-alerts.js";
import { cortexLog } from "../cortex-log.js";
import { CORTEX_DESK_LIVE_AGENT_ID, type CortexLiveMessage } from "../types.js";

/** `type` of the live message a new budget alert travels as (desk channel; the UI refreshes its budgets on it). */
export const BUDGET_ALERT_TYPE = "CortexBudgetAlert";

function liveOf(row: BudgetEventRow, runId: string, now: number): CortexLiveMessage {
  return {
    v: 1,
    ts: now,
    agentId: CORTEX_DESK_LIVE_AGENT_ID,
    runId: row.runId ?? runId,
    source: "eventbus",
    type: BUDGET_ALERT_TYPE,
    payload: { ...row },
  };
}

/** New alerts caused by `event` (run `runId`), as live messages for the desk channel. */
export function budgetAlertsAfter(db: CortexDb, event: AgentEvent, runId: string, now: number = Date.now()): CortexLiveMessage[] {
  const tag = event._tag;
  if (tag !== "LLMRequestCompleted" && tag !== "AgentCompleted") return [];
  try {
    const rows: BudgetEventRow[] = [];
    if (event._tag === "AgentCompleted" && event.terminationReason === "budget_exceeded") {
      const run = db.prepare("SELECT cost_usd AS costUsd FROM cortex_runs WHERE run_id = ?").get(runId) as { costUsd: number } | null;
      const stopped = recordRunStopped(db, { runId, costUsd: run?.costUsd ?? 0 }, event.error, now);
      if (stopped) rows.push(stopped);
    }
    // No budget set (the common case): nothing to measure.
    if (listBudgets(db).some((b) => b.enabled && b.period !== "run")) rows.push(...evaluateAlerts(db, now));
    return rows.map((r) => liveOf(r, runId, now));
  } catch (e) {
    cortexLog("warn", "budget", "budget alert check failed; the event was kept", { error: String(e) });
    return [];
  }
}
