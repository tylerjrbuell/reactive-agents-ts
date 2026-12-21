import { describe, test, expect, afterEach } from "bun:test";
import { Effect } from "effect";
import { existsSync, unlinkSync } from "node:fs";
import { CostService, CostServiceLive } from "../src/cost-service.js";
import { BudgetExceededError } from "../src/errors.js";

const RESTART_DB = "/tmp/cost-service-restart-test.db";

afterEach(() => {
  for (const f of [RESTART_DB, `${RESTART_DB}-wal`, `${RESTART_DB}-shm`]) {
    if (existsSync(f)) unlinkSync(f);
  }
});

const TestCostLayer = CostServiceLive();

const runWithCost = <A>(
  effect: Effect.Effect<A, any, CostService>,
) => Effect.runPromise(Effect.provide(effect, TestCostLayer));

describe("CostService", () => {
  test("routes simple tasks to haiku", async () => {
    const model = await runWithCost(
      Effect.gen(function* () {
        const cost = yield* CostService;
        return yield* cost.routeToModel("What is 2+2?");
      }),
    );
    expect(model.tier).toBe("haiku");
  });

  test("routes complex tasks to higher tier", async () => {
    const model = await runWithCost(
      Effect.gen(function* () {
        const cost = yield* CostService;
        return yield* cost.routeToModel(
          "Analyze the following code, compare it against best practices, evaluate performance characteristics, and then synthesize a comprehensive refactoring plan with step-by-step instructions.",
        );
      }),
    );
    expect(["sonnet", "opus"]).toContain(model.tier);
  });

  test("caches and retrieves responses", async () => {
    const cached = await runWithCost(
      Effect.gen(function* () {
        const cost = yield* CostService;
        yield* cost.cacheResponse("What is TypeScript?", "TypeScript is a typed superset of JavaScript.", "haiku");
        return yield* cost.checkCache("What is TypeScript?");
      }),
    );
    expect(cached).toBe("TypeScript is a typed superset of JavaScript.");
  });

  test("returns null for cache misses", async () => {
    const cached = await runWithCost(
      Effect.gen(function* () {
        const cost = yield* CostService;
        return yield* cost.checkCache("never seen before query");
      }),
    );
    expect(cached).toBeNull();
  });

  test("enforces budget limits", async () => {
    const result = await runWithCost(
      Effect.gen(function* () {
        const cost = yield* CostService;
        return yield* cost.checkBudget(999, "agent-1", "session-1").pipe(Effect.flip);
      }),
    );
    expect(result._tag).toBe("BudgetExceededError");
  });

  test("generates accurate cost reports", async () => {
    const report = await runWithCost(
      Effect.gen(function* () {
        const cost = yield* CostService;

        yield* cost.recordCost({
          agentId: "agent-1",
          sessionId: "sess-1",
          model: "claude-haiku",
          tier: "haiku",
          inputTokens: 1000,
          outputTokens: 500,
          cost: 0.002,
          cachedHit: false,
          taskType: "qa",
          latencyMs: 500,
        });

        yield* cost.recordCost({
          agentId: "agent-1",
          sessionId: "sess-1",
          model: "claude-sonnet",
          tier: "sonnet",
          inputTokens: 2000,
          outputTokens: 1000,
          cost: 0.021,
          cachedHit: false,
          taskType: "analysis",
          latencyMs: 1500,
        });

        return yield* cost.getReport("session", "agent-1");
      }),
    );
    expect(report.totalRequests).toBe(2);
    expect(report.totalCost).toBeCloseTo(0.023, 3);
    expect(report.avgLatencyMs).toBe(1000);
  });

  test("compresses long prompts", async () => {
    const longPrompt = "This is a test prompt.\n\n\n\n\n\nWith    lots    of    extra    whitespace.\n\n\n\nAnd    multiple    blank    lines    repeated    many    times.".repeat(20);
    const result = await runWithCost(
      Effect.gen(function* () {
        const cost = yield* CostService;
        return yield* cost.compressPrompt(longPrompt);
      }),
    );
    expect(result.savedTokens).toBeGreaterThan(0);
    expect(result.compressed.length).toBeLessThan(longPrompt.length);
  });

  test("provides budget status", async () => {
    const status = await runWithCost(
      Effect.gen(function* () {
        const cost = yield* CostService;
        return yield* cost.getBudgetStatus("agent-1");
      }),
    );
    expect(status.limits.daily).toBe(25.0);
    expect(status.percentUsedDaily).toBe(0);
  });

  test("recordCost updates BudgetEnforcer spend and blocks subsequent runs exceeding caps", async () => {
    const layer = CostServiceLive({
      perRequest: 10.0,
      perSession: 2.0,
      daily: 3.0,
      monthly: 4.0,
    });

    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const cost = yield* CostService;
          yield* cost.recordCost({
            agentId: "agent-cap",
            sessionId: "sess-a",
            model: "claude-sonnet-4-6",
            tier: "sonnet",
            inputTokens: 1000,
            outputTokens: 500,
            cacheReadTokens: 250,
            cacheWriteTokens: 100,
            cost: 1.5,
            cachedHit: false,
            taskType: "analysis",
            latencyMs: 200,
          });

          const statusAfterFirst = yield* cost.getBudgetStatus("agent-cap");
          const sessionBlocked = yield* cost
            .checkBudget(0.6, "agent-cap", "sess-a")
            .pipe(Effect.flip);

          // New session still hits daily cap after another 1.6 spend
          yield* cost.recordCost({
            agentId: "agent-cap",
            sessionId: "sess-b",
            model: "claude-sonnet-4-6",
            tier: "sonnet",
            inputTokens: 1000,
            outputTokens: 500,
            cost: 1.6,
            cachedHit: false,
            taskType: "analysis",
            latencyMs: 200,
          });
          const dailyBlocked = yield* cost
            .checkBudget(0.1, "agent-cap", "sess-c")
            .pipe(Effect.flip);

          return { statusAfterFirst, sessionBlocked, dailyBlocked };
        }),
        layer,
      ),
    );

    expect(outcome.statusAfterFirst.currentDaily).toBeCloseTo(1.5, 6);
    expect(outcome.statusAfterFirst.currentMonthly).toBeCloseTo(1.5, 6);
    expect(outcome.sessionBlocked.budgetType).toBe("perSession");
    expect(outcome.dailyBlocked.budgetType).toBe("daily");
  });

  test("persisted SQLite BudgetDb spend auto-hydrates across a fresh CostServiceLive instance", async () => {
    const limits = {
      perRequest: 10.0,
      perSession: 10.0,
      daily: 2.0,
      monthly: 2.5,
    };

    // Process 1 records $1.80
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const cost = yield* CostService;
          yield* cost.recordCost({
            agentId: "agent-persist",
            sessionId: "sess-1",
            model: "claude-sonnet-4-6",
            tier: "sonnet",
            inputTokens: 500,
            outputTokens: 200,
            cost: 1.8,
            cachedHit: false,
            taskType: "qa",
            latencyMs: 100,
          });
        }),
        CostServiceLive(limits, { dbPath: RESTART_DB }),
      ),
    );

    // Process 2 (fresh layer, no manual hydrate) sees $1.80 and blocks $0.30 against $2.00 daily cap
    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const cost = yield* CostService;
          const status = yield* cost.getBudgetStatus("agent-persist");
          const blocked = yield* cost
            .checkBudget(0.3, "agent-persist", "sess-2")
            .pipe(Effect.flip);
          return { status, blocked };
        }),
        CostServiceLive(limits, { dbPath: RESTART_DB }),
      ),
    );

    expect(outcome.status.currentDaily).toBeCloseTo(1.8, 6);
    expect(outcome.status.currentMonthly).toBeCloseTo(1.8, 6);
    expect(outcome.blocked.budgetType).toBe("daily");
  });
});
