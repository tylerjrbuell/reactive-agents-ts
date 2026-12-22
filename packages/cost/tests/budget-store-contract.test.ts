import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, test, expect } from "bun:test";
import { makeBudgetDb } from "../src/budgets/budget-db.js";
import { makeInMemoryBudgetStore } from "../src/budgets/in-memory-budget-store.js";
import { runBudgetStoreContract } from "../src/testing/index.js";
import { CostService, CostServiceLive } from "../src/cost-service.js";
import { createCostLayer } from "../src/runtime.js";
import type { CostEntry } from "../src/types.js";

let n = 0;
runBudgetStoreContract("sqlite", async () => {
  const path = join(tmpdir(), `budget-contract-${process.pid}-${Date.now()}-${n++}.db`);
  const store = await Effect.runPromise(makeBudgetDb(path));
  return {
    store,
    cleanup: () => {
      for (const f of [path, `${path}-wal`, `${path}-shm`]) {
        if (existsSync(f)) unlinkSync(f);
      }
    },
  };
});

runBudgetStoreContract("in-memory", async () => ({
  store: await Effect.runPromise(makeInMemoryBudgetStore()),
}));

describe("CostServiceLive store option", () => {
  const entry: Omit<CostEntry, "id" | "timestamp"> = {
    agentId: "agent-1",
    sessionId: "sess-1",
    model: "m",
    tier: "haiku",
    inputTokens: 1,
    outputTokens: 1,
    cost: 0.4,
    cachedHit: false,
    taskType: "t",
    latencyMs: 1,
  };

  const record = (store: Parameters<typeof createCostLayer>[1]) =>
    Effect.gen(function* () {
      const svc = yield* CostService;
      yield* svc.recordCost(entry);
      return yield* svc.getBudgetStatus("agent-1");
    }).pipe(Effect.provide(createCostLayer(undefined, store)));

  test("records and persists across two layer builds sharing one store", async () => {
    const store = await Effect.runPromise(makeInMemoryBudgetStore());
    const first = await Effect.runPromise(record({ store }));
    const second = await Effect.runPromise(record({ store }));
    expect(first.currentDaily).toBeCloseTo(0.4);
    expect(second.currentDaily).toBeCloseTo(0.8);
  });

  test("store takes precedence over dbPath", async () => {
    const store = await Effect.runPromise(makeInMemoryBudgetStore());
    const bad = "/nonexistent-dir/should-not-open.db";
    await Effect.runPromise(record({ store, dbPath: bad }));
    expect(existsSync(bad)).toBe(false);
    expect(await Effect.runPromise(store.loadSpend("agent-1", `daily:${new Date().toISOString().slice(0, 10)}`))).toBeCloseTo(0.4);
  });

  test("CostServiceLive is still exported", () => {
    expect(typeof CostServiceLive).toBe("function");
  });
});
