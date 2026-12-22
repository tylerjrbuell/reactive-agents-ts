import { describe, test, expect } from "bun:test";
import { Effect } from "effect";
import type { BudgetStore } from "../budgets/budget-db.js";
import { makeBudgetEnforcer } from "../budgets/budget-enforcer.js";
import { todayKey, monthKey } from "../budgets/budget-db.js";
import type { BudgetLimits } from "../types.js";

/**
 * A store under test plus an optional hook to reopen the same underlying
 * data (used for the durability check). Stores without durable state omit it.
 */
export interface BudgetStoreHandle {
  readonly store: BudgetStore;
  /** Release resources and delete any backing files. Called after each test. */
  readonly cleanup?: () => Promise<void> | void;
}

const limits: BudgetLimits = { perRequest: 1.0, perSession: 5.0, daily: 10.0, monthly: 100.0 };

/**
 * Reusable contract suite every `BudgetStore` must pass. Register it from a
 * test file with a factory that returns a fresh, empty store per test.
 * Uses `bun:test`, so import it from `@reactive-agents/cost/testing`, never
 * from the package root.
 */
export const runBudgetStoreContract = (
  name: string,
  makeStore: () => Promise<BudgetStoreHandle> | BudgetStoreHandle,
): void => {
  const withStore = async <A>(body: (store: BudgetStore) => Effect.Effect<A>): Promise<A> => {
    const handle = await makeStore();
    try {
      return await Effect.runPromise(body(handle.store));
    } finally {
      await Effect.runPromise(handle.store.close());
      await handle.cleanup?.();
    }
  };

  describe(`BudgetStore contract: ${name}`, () => {
    test("empty state loads as 0", async () => {
      const spend = await withStore((s) => s.loadSpend("a", "daily:2026-03-06"));
      expect(spend).toBe(0);
    });

    test("addSpend then loadSpend returns the recorded spend", async () => {
      const spend = await withStore((s) =>
        Effect.gen(function* () {
          yield* s.addSpend("a", "daily:2026-03-06", 2.5);
          return yield* s.loadSpend("a", "daily:2026-03-06");
        }),
      );
      expect(spend).toBe(2.5);
    });

    test("addSpend accumulates", async () => {
      const spend = await withStore((s) =>
        Effect.gen(function* () {
          yield* s.addSpend("a", "daily:2026-03-06", 3.5);
          yield* s.addSpend("a", "daily:2026-03-06", 1.25);
          return yield* s.loadSpend("a", "daily:2026-03-06");
        }),
      );
      expect(spend).toBe(4.75);
    });

    test("daily and monthly periods are isolated", async () => {
      const [daily, monthly] = await withStore((s) =>
        Effect.gen(function* () {
          yield* s.addSpend("a", "daily:2026-03-06", 1);
          yield* s.addSpend("a", "monthly:2026-03", 7);
          return [
            yield* s.loadSpend("a", "daily:2026-03-06"),
            yield* s.loadSpend("a", "monthly:2026-03"),
          ] as const;
        }),
      );
      expect(daily).toBe(1);
      expect(monthly).toBe(7);
    });

    test("different period keys of the same kind are isolated", async () => {
      const other = await withStore((s) =>
        Effect.gen(function* () {
          yield* s.addSpend("a", "daily:2026-03-06", 9);
          return yield* s.loadSpend("a", "daily:2026-03-07");
        }),
      );
      expect(other).toBe(0);
    });

    test("agents are isolated", async () => {
      const [a, b] = await withStore((s) =>
        Effect.gen(function* () {
          yield* s.addSpend("a", "daily:2026-03-06", 4);
          yield* s.addSpend("b", "daily:2026-03-06", 6);
          return [
            yield* s.loadSpend("a", "daily:2026-03-06"),
            yield* s.loadSpend("b", "daily:2026-03-06"),
          ] as const;
        }),
      );
      expect(a).toBe(4);
      expect(b).toBe(6);
    });

    test("enforcer hydrates persisted spend from the store", async () => {
      const status = await withStore((s) =>
        Effect.gen(function* () {
          yield* s.addSpend("a", `daily:${todayKey()}`, 7);
          yield* s.addSpend("a", `monthly:${monthKey()}`, 42);
          const enforcer = yield* makeBudgetEnforcer(limits, s);
          yield* enforcer.hydrate("a");
          return yield* enforcer.getStatus("a");
        }),
      );
      expect(status.currentDaily).toBe(7);
      expect(status.currentMonthly).toBe(42);
    });

    test("enforcer rejects over-limit spend using stored history", async () => {
      const result = await withStore((s) =>
        Effect.gen(function* () {
          yield* s.addSpend("a", `daily:${todayKey()}`, 9.8);
          const enforcer = yield* makeBudgetEnforcer(limits, s);
          return yield* Effect.either(enforcer.check(0.5, "a", "sess"));
        }),
      );
      expect(result._tag).toBe("Left");
      if (result._tag === "Left") expect(result.left.budgetType).toBe("daily");
    });

    test("enforcer record writes through to the store", async () => {
      const [daily, monthly] = await withStore((s) =>
        Effect.gen(function* () {
          const enforcer = yield* makeBudgetEnforcer(limits, s);
          yield* enforcer.record(0.5, "a", "sess");
          yield* enforcer.record(0.25, "a", "sess");
          return [
            yield* s.loadSpend("a", `daily:${todayKey()}`),
            yield* s.loadSpend("a", `monthly:${monthKey()}`),
          ] as const;
        }),
      );
      expect(daily).toBe(0.75);
      expect(monthly).toBe(0.75);
    });
  });
};
