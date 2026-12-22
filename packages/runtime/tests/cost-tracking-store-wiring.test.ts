// Run: bun test packages/runtime/tests/cost-tracking-store-wiring.test.ts --timeout 20000
//
// `.withCostTracking({ store })` hands the BudgetStore to the cost service, so
// two agents sharing one store accumulate daily spend there (multi-replica
// budgets, issue #313). Deterministic priced test provider; no live model.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { makeInMemoryBudgetStore, type BudgetStore } from "@reactive-agents/cost";
import { LLMService, TestLLMService, type StreamEvent } from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../src/index.js";

const PRICE = 0.01;
const priced = <U extends { readonly estimatedCost?: number }>(u: U) => ({
  ...u,
  estimatedCost: PRICE,
  priceSource: "price-book" as const,
});

const pricedProvider = () => {
  const base = TestLLMService([{ text: "Done." }]);
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: (req) => base.complete(req).pipe(Effect.map((r) => ({ ...r, usage: priced(r.usage) }))),
      stream: (req) =>
        base.stream(req).pipe(
          Effect.map((s) =>
            Stream.map(s, (ev: StreamEvent): StreamEvent => (ev.type === "usage" ? { ...ev, usage: priced(ev.usage) } : ev)),
          ),
        ),
    }),
  );
};

const build = (name: string, options?: Parameters<ReturnType<typeof ReactiveAgents.create>["withCostTracking"]>[0]) =>
  ReactiveAgents.create()
    .withName(name)
    .withProvider("test")
    .withReplayLLM(pricedProvider())
    .withCostTracking(options)
    .build();

const dailyTotal = (store: { loadSpend: (a: string, p: string) => Effect.Effect<number> }, agentIds: readonly string[]) =>
  Effect.runPromise(
    Effect.forEach(agentIds, (id) =>
      Effect.sync(() => new Date().toISOString().slice(0, 10)).pipe(
        Effect.flatMap((day) => store.loadSpend(id, `daily:${day}`)),
      ),
    ).pipe(Effect.map((xs) => xs.reduce((a, b) => a + b, 0))),
  );

describe("withCostTracking({ store })", () => {
  it("two agents sharing one store record spend there", async () => {
    const inner = await Effect.runPromise(makeInMemoryBudgetStore());
    const writers = new Set<string>();
    const store: BudgetStore = {
      ...inner,
      addSpend: (agentId, period, cost) => {
        writers.add(agentId);
        return inner.addSpend(agentId, period, cost);
      },
    };
    const a = await build("store-agent-a", { daily: 5, store });
    const b = await build("store-agent-b", { daily: 5, store });
    await a.run("hello");
    await b.run("hello");
    await a.dispose();
    await b.dispose();
    expect(writers.size).toBeGreaterThanOrEqual(2);
    expect(await dailyTotal(store, [...writers])).toBeGreaterThan(0);
  });

  it("no-arg and limits-only signatures still build and run", async () => {
    const plain = await build("store-plain");
    const limited = await build("store-limits", { daily: 5 });
    expect((await plain.run("hello")).success).toBe(true);
    expect((await limited.run("hello")).success).toBe(true);
  });

  it("toConfig omits the live store", async () => {
    const store = await Effect.runPromise(makeInMemoryBudgetStore());
    const config = ReactiveAgents.create().withCostTracking({ daily: 5, store }).toConfig();
    expect(config.costTracking).toEqual({ daily: 5 });
  });

  it("rejects a store missing BudgetStore methods", () => {
    expect(() =>
      // @ts-expect-error store lacks addSpend/close
      ReactiveAgents.create().withCostTracking({ store: { loadSpend: () => Effect.succeed(0) } }),
    ).toThrow(/addSpend.*close/);
  });
});
