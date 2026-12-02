/**
 * Spend budgets and their alert history (`services/budget-evaluator.ts` holds the rules). Tables are
 * additive, created by `applySchema`.
 */
import type { CortexDb } from "./toolset-queries.js";
import type { Budget, BudgetInput, BudgetPeriod, BudgetScope, RunTarget } from "../services/budget-evaluator.js";

type Database = CortexDb;

interface BudgetSqlRow {
  id: string;
  scope: BudgetScope;
  scopeId: string | null;
  period: BudgetPeriod;
  limitUsd: number;
  warnPct: number;
  enabled: number;
  createdAt: number;
  updatedAt: number;
}

const COLS = `id, scope, scope_id AS scopeId, period, limit_usd AS limitUsd, warn_pct AS warnPct,
  enabled, created_at AS createdAt, updated_at AS updatedAt`;

const toBudget = (r: BudgetSqlRow): Budget => ({ ...r, enabled: r.enabled !== 0 });

/** Every budget, oldest first. */
export function listBudgets(db: Database): Budget[] {
  return (db.prepare(`SELECT ${COLS} FROM cortex_budgets ORDER BY created_at ASC, id ASC`).all() as BudgetSqlRow[]).map(toBudget);
}

/** One budget, or null. */
export function getBudget(db: Database, id: string): Budget | null {
  const r = db.prepare(`SELECT ${COLS} FROM cortex_budgets WHERE id = ?`).get(id) as BudgetSqlRow | null;
  return r ? toBudget(r) : null;
}

/** True when another budget has the same scope, scope id and period (one limit per combination). */
export function budgetExists(db: Database, input: BudgetInput, exceptId?: string): boolean {
  const r = db
    .prepare(`SELECT id FROM cortex_budgets WHERE scope = ? AND COALESCE(scope_id, '') = ? AND period = ? AND id != ? LIMIT 1`)
    .get(input.scope, input.scopeId ?? "", input.period, exceptId ?? "") as { id: string } | null;
  return r !== null;
}

/** Number of budgets (the cap is `MAX_BUDGETS` in `services/budget-evaluator.ts`). */
export function countBudgets(db: Database): number {
  return (db.prepare("SELECT COUNT(*) AS c FROM cortex_budgets").get() as { c: number }).c;
}

/** Insert a checked budget. The caller has checked the cap (`MAX_BUDGETS`) and uniqueness. */
export function insertBudget(db: Database, id: string, input: BudgetInput, now: number): Budget {
  db.prepare(
    `INSERT INTO cortex_budgets (id, scope, scope_id, period, limit_usd, warn_pct, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.scope, input.scopeId, input.period, input.limitUsd, input.warnPct, input.enabled ? 1 : 0, now, now);
  return { id, scope: input.scope, scopeId: input.scopeId, period: input.period, limitUsd: input.limitUsd, warnPct: input.warnPct, enabled: input.enabled, createdAt: now, updatedAt: now };
}

/** Replace a budget's fields; null when it does not exist. */
export function updateBudget(db: Database, id: string, input: BudgetInput, now: number): Budget | null {
  const res = db
    .prepare(`UPDATE cortex_budgets SET scope = ?, scope_id = ?, period = ?, limit_usd = ?, warn_pct = ?, enabled = ?, updated_at = ? WHERE id = ?`)
    .run(input.scope, input.scopeId, input.period, input.limitUsd, input.warnPct, input.enabled ? 1 : 0, now, id);
  // A changed limit is a new measurement: its warn / exceeded crossings may alert again this window.
  if (res.changes > 0) db.prepare("DELETE FROM cortex_budget_events WHERE budget_id = ? AND kind IN ('warn', 'exceeded')").run(id);
  return res.changes > 0 ? getBudget(db, id) : null;
}

/** Delete a budget and its alert history; false when it did not exist. */
export function deleteBudget(db: Database, id: string): boolean {
  const res = db.prepare("DELETE FROM cortex_budgets WHERE id = ?").run(id);
  db.prepare("DELETE FROM cortex_budget_events WHERE budget_id = ?").run(id);
  return res.changes > 0;
}

/** Whether a run counts toward a budget's spend, as SQL conditions on `cortex_runs`. */
function targetClause(b: Budget): { readonly sql: string; readonly args: (string | number)[] } {
  if (b.scope === "agent") return { sql: " AND agent_id = ?", args: [b.scopeId ?? ""] };
  if (b.scope === "model") {
    const key = b.scopeId ?? "";
    const i = key.indexOf("/");
    return { sql: " AND provider = ? AND model = ?", args: [key.slice(0, i), key.slice(i + 1)] };
  }
  return { sql: "", args: [] };
}

/** Spend of the runs started in `[start, end)` that a budget covers: the stored run totals, and whether any lacks a price. */
export function spendInWindow(db: Database, b: Budget, start: number, end: number): { usd: number; complete: boolean } {
  const t = targetClause(b);
  // Live run rows plus the archive of runs retention has since dropped (`db/schema.ts`).
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS usd, COALESCE(SUM(CASE WHEN cost_complete = 0 THEN 1 ELSE 0 END), 0) AS partial FROM (
         SELECT cost_usd, cost_complete FROM cortex_runs WHERE started_at >= ? AND started_at < ?${t.sql}
         UNION ALL
         SELECT cost_usd, cost_complete FROM cortex_budget_spend_archive WHERE started_at >= ? AND started_at < ?${t.sql}
       )`,
    )
    .get(start, end, ...t.args, start, end, ...t.args) as { usd: number; partial: number };
  return { usd: r.usd, complete: r.partial === 0 };
}

/** Kinds of alert history rows. */
export type BudgetEventKind = "warn" | "exceeded" | "stopped" | "blocked" | "overridden";

export interface BudgetEventRow {
  readonly id: number;
  readonly budgetId: string | null;
  readonly kind: BudgetEventKind;
  readonly windowKey: string;
  readonly runId: string | null;
  readonly at: number;
  readonly spentUsd: number;
  readonly limitUsd: number;
  readonly message: string;
}

const EVENT_COLS = `id, budget_id AS budgetId, kind, window_key AS windowKey, run_id AS runId, at,
  spent_usd AS spentUsd, limit_usd AS limitUsd, message`;

/** Alert history kept (newest); older rows are dropped on insert. */
export const MAX_BUDGET_EVENTS = 500;

/**
 * Record an alert. `warn` and `exceeded` dedupe per budget, window and kind: the second insert for the
 * same window is ignored and returns null, so each threshold alerts once per period. Others always insert.
 */
export function insertBudgetEvent(
  db: Database,
  e: { readonly budgetId: string | null; readonly kind: BudgetEventKind; readonly windowKey?: string; readonly runId?: string | null; readonly spentUsd: number; readonly limitUsd: number; readonly message: string },
  now: number,
): BudgetEventRow | null {
  const res = db
    .prepare(
      `INSERT OR IGNORE INTO cortex_budget_events (budget_id, kind, window_key, run_id, at, spent_usd, limit_usd, message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(e.budgetId, e.kind, e.windowKey ?? "", e.runId ?? null, now, e.spentUsd, e.limitUsd, e.message);
  if (res.changes === 0) return null;
  db.prepare("DELETE FROM cortex_budget_events WHERE id <= (SELECT id FROM cortex_budget_events ORDER BY id DESC LIMIT 1 OFFSET ?)").run(MAX_BUDGET_EVENTS);
  return db.prepare(`SELECT ${EVENT_COLS} FROM cortex_budget_events WHERE id = ?`).get(Number(res.lastInsertRowid)) as BudgetEventRow;
}

/** Newest alert rows first, at most `limit`; one run's when `runId` is given. */
export function listBudgetEvents(db: Database, opts: { readonly limit: number; readonly runId?: string; readonly sinceId?: number }): BudgetEventRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (opts.runId) {
    where.push("run_id = ?");
    args.push(opts.runId);
  }
  if (opts.sinceId !== undefined) {
    where.push("id > ?");
    args.push(opts.sinceId);
  }
  const sql = `SELECT ${EVENT_COLS} FROM cortex_budget_events${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
  return db.prepare(sql).all(...args, opts.limit) as BudgetEventRow[];
}

/** Display name of a saved agent, or the id. */
export function agentNameOf(db: Database, agentId: string): string | undefined {
  const r = db.prepare("SELECT name FROM cortex_agents WHERE agent_id = ?").get(agentId) as { name: string } | null;
  return r?.name;
}

/** The run's target (agent, provider, model) from its row, for matching budgets. */
export function runTargetOf(db: Database, runId: string): (RunTarget & { agentId: string }) | null {
  const r = db.prepare("SELECT agent_id AS agentId, provider, model FROM cortex_runs WHERE run_id = ?").get(runId) as
    | { agentId: string; provider: string | null; model: string | null }
    | null;
  return r;
}
