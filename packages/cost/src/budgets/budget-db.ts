import { Effect } from "effect";
import { Database } from "@reactive-agents/runtime-shim";

/**
 * Pluggable persistence for budget spend tracking. Stores daily and monthly
 * spend keyed by (agentId, period). Period keys look like
 * "daily:2026-03-06" or "monthly:2026-03". Implement this to back budgets
 * with Postgres, Redis or any shared store; the default is SQLite
 * (`makeBudgetDb`). Every implementation should pass `runBudgetStoreContract`
 * from `@reactive-agents/cost/testing`.
 */
export interface BudgetStore {
  /** Load spend for a given agent and period. Returns 0 if no record. */
  readonly loadSpend: (agentId: string, period: string) => Effect.Effect<number, never>;
  /** Atomically add cost to an agent's period spend. */
  readonly addSpend: (agentId: string, period: string, cost: number) => Effect.Effect<void, never>;
  /** Release the store's resources. */
  readonly close: () => Effect.Effect<void, never>;
}

/** Back-compat alias for `BudgetStore`. */
export type BudgetDb = BudgetStore;

/** SQLite-backed `BudgetStore` (the default persistence). */
export const makeBudgetDb = (dbPath: string): Effect.Effect<BudgetStore, never> =>
  Effect.sync(() => {
    const db = new Database(dbPath, { create: true });
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS budget_spend (
        agent_id TEXT NOT NULL,
        period   TEXT NOT NULL,
        spend    REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, period)
      )
    `);

    const loadStmt = db.prepare(
      "SELECT spend FROM budget_spend WHERE agent_id = ? AND period = ?",
    );
    const upsertStmt = db.prepare(
      `INSERT INTO budget_spend (agent_id, period, spend)
       VALUES (?, ?, ?)
       ON CONFLICT(agent_id, period) DO UPDATE SET spend = spend + excluded.spend`,
    );

    return {
      loadSpend: (agentId, period) =>
        Effect.sync(() => {
          const row = loadStmt.get(agentId, period);
          if (row !== null && typeof row === "object" && "spend" in row) {
            const spend = (row as { spend: unknown }).spend;
            return typeof spend === "number" ? spend : 0;
          }
          return 0;
        }),

      addSpend: (agentId, period, cost) =>
        Effect.sync(() => {
          upsertStmt.run(agentId, period, cost);
        }),

      close: () =>
        Effect.sync(() => {
          db.close();
        }),
    } satisfies BudgetStore;
  });

/** Today in YYYY-MM-DD format (UTC). */
export const todayKey = (): string => {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
};

/** This month in YYYY-MM format (UTC). */
export const monthKey = (): string => {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};
