/**
 * Budget status and alerts: measure the `day` and `month` budgets against recorded run spend, write
 * the first `warn` and `exceeded` crossing of each window to the alert history (once per budget,
 * window and kind: `db/budget-queries.ts` dedupes), and record a run the framework stopped on its
 * per-run cap (the framework checks it before each model call, so a run can end up to one call over the
 * cap). Rules live in `budget-evaluator.ts`; this module only reads, measures and records.
 *
 * Alerts reach the UI two ways: a live message on the desk channel (`ingest-service` broadcasts what
 * {@link evaluateAlerts} returns) and `GET /api/budgets` (each budget carries its status), which the UI reads on load.
 */
import type { CortexDb } from "../db/toolset-queries.js";
import {
  agentNameOf,
  insertBudgetEvent,
  listBudgets,
  spendInWindow,
  type BudgetEventRow,
} from "../db/budget-queries.js";
import {
  budgetApplies,
  budgetLabel,
  evaluateBudget,
  usdText,
  type Budget,
  type BudgetStatus,
  type RunTarget,
} from "./budget-evaluator.js";

/** A budget that has a window (`day` or `month`). */
const isWindowed = (b: Budget): b is Budget & { readonly period: "day" | "month" } => b.period !== "run";

/**
 * Measure every enabled `day` and `month` budget at `now`; with a `target`, only those that cover it.
 * Disabled budgets are skipped. A budget scoped to a free (local) model measures $0 and stays ok.
 */
export function budgetStatusesOf(db: CortexDb, now: number, target?: RunTarget): BudgetStatus[] {
  return listBudgets(db)
    .filter(isWindowed)
    .filter((b) => b.enabled && (target === undefined || budgetApplies(b, target)))
    .map((b) => {
      const w = evaluateBudget(b, { usd: 0, complete: true }, now).window;
      return evaluateBudget(b, spendInWindow(db, b, w.start, w.end), now);
    });
}

/** Same as {@link budgetStatusesOf}, for every budget including disabled ones (the Costs page lists them). */
export function allBudgetStatuses(db: CortexDb, now: number): BudgetStatus[] {
  return listBudgets(db)
    .filter(isWindowed)
    .map((b) => {
      const w = evaluateBudget(b, { usd: 0, complete: true }, now).window;
      return evaluateBudget(b, spendInWindow(db, b, w.start, w.end), now);
    });
}

function windowWord(period: "day" | "month"): string {
  return period === "day" ? "today (UTC)" : "this month (UTC)";
}

/**
 * Record the first `warn` / `exceeded` crossing of every enabled window budget and return the new
 * alerts (none when everything was already recorded for its window). Cheap enough to call after
 * each model call: one aggregate per window budget.
 */
export function evaluateAlerts(db: CortexDb, now: number): BudgetEventRow[] {
  const fresh: BudgetEventRow[] = [];
  for (const s of budgetStatusesOf(db, now)) {
    if (s.state === "ok") continue;
    const b = s.budget;
    const label = budgetLabel(b, b.scope === "agent" && b.scopeId ? agentNameOf(db, b.scopeId) : undefined);
    const money = `${usdText(s.spentUsd)} of ${usdText(b.limitUsd)} ${windowWord(b.period as "day" | "month")}`;
    const message =
      s.state === "exceeded"
        ? `${label} is used up: ${money}. New runs are blocked until it resets; you can override once.`
        : `${label} is at ${Math.floor(s.pct)}%: ${money}.`;
    const row = insertBudgetEvent(
      db,
      { budgetId: b.id, kind: s.state, windowKey: s.window.key, spentUsd: s.spentUsd, limitUsd: b.limitUsd, message },
      now,
    );
    if (row) fresh.push(row);
  }
  return fresh;
}

/**
 * Record that the framework ended a run on its budget (`AgentCompleted.terminationReason:
 * "budget_exceeded"`). `error` is the framework's reason text, e.g. `budget_exceeded: cost $0.0123 ≥
 * costLimit $0.0100`; it is kept as the detail. Returns the new row, or null for a run already recorded.
 */
export function recordRunStopped(
  db: CortexDb,
  run: { readonly runId: string; readonly costUsd: number },
  error: string | undefined,
  now: number,
): BudgetEventRow | null {
  const exists = db.prepare("SELECT 1 AS x FROM cortex_budget_events WHERE run_id = ? AND kind = 'stopped' LIMIT 1").get(run.runId);
  if (exists) return null;
  const limit = /costLimit \$([0-9.]+)/.exec(error ?? "")?.[1];
  const limitUsd = limit !== undefined ? Number.parseFloat(limit) : 0;
  const why = (error ?? "").replace(/^budget_exceeded:\s*/, "");
  const message = limitUsd > 0 ? `Stopped by budget: ${usdText(limitUsd)} cap` : "Stopped by budget";
  return insertBudgetEvent(
    db,
    { budgetId: null, kind: "stopped", runId: run.runId, spentUsd: run.costUsd, limitUsd, message: why ? `${message} (${why})` : message },
    now,
  );
}
