import { Effect } from "effect";
import type { BudgetStore } from "./budget-db.js";

/**
 * Process-local `BudgetStore`: spend lives in a Map, so nothing touches disk.
 * Suited to tests, serverless handlers and single-process runs. Share one
 * instance between layers to carry spend across layer builds; spend is lost
 * when the process exits.
 */
export const makeInMemoryBudgetStore = (): Effect.Effect<BudgetStore, never> =>
  Effect.sync(() => {
    const spend = new Map<string, number>();
    // JSON key avoids separator collisions between agentId and period.
    const key = (agentId: string, period: string): string => JSON.stringify([agentId, period]);

    return {
      loadSpend: (agentId, period) =>
        Effect.sync(() => spend.get(key(agentId, period)) ?? 0),
      addSpend: (agentId, period, cost) =>
        Effect.sync(() => {
          const k = key(agentId, period);
          spend.set(k, (spend.get(k) ?? 0) + cost);
        }),
      close: () =>
        Effect.sync(() => {
          spend.clear();
        }),
    } satisfies BudgetStore;
  });
