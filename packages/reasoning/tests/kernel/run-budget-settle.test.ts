// Pins the run meter's settled rule: once the runtime settles a run's spend,
// later LLM calls (e.g. the forked debrief synthesis) must not add to it.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  addRunSpend,
  addTokenSpend,
  applyRunSpend,
  isRunMeterSettled,
  makeRunBudgetMeter,
  noteCacheRead,
  settleRunMeter,
  tokenSpendOf,
  usageSpend,
  withRunBudgetMeter,
} from "../../src/kernel/run-budget.js";

const spend = { tokens: 100, cost: 0.5, inputTokens: 60, outputTokens: 40, llmCalls: 1 };

describe("run budget meter — settled", () => {
  test("spend before settle is counted", () => {
    const meter = makeRunBudgetMeter();
    applyRunSpend(meter, spend);
    expect(meter.tokens).toBe(100);
    expect(isRunMeterSettled(meter)).toBe(false);
  });

  test("applyRunSpend after settleRunMeter adds nothing", () => {
    const meter = makeRunBudgetMeter();
    applyRunSpend(meter, spend);
    settleRunMeter(meter);
    applyRunSpend(meter, spend);
    expect(isRunMeterSettled(meter)).toBe(true);
    expect(meter).toMatchObject({ tokens: 100, cost: 0.5, inputTokens: 60, outputTokens: 40, llmCalls: 1 });
  });

  test("ambient addRunSpend after settle adds nothing", async () => {
    const meter = makeRunBudgetMeter();
    await Effect.runPromise(
      withRunBudgetMeter(
        Effect.gen(function* () {
          yield* addRunSpend(spend);
          settleRunMeter(meter);
          yield* addRunSpend(spend);
        }),
        meter,
      ),
    );
    expect(meter.tokens).toBe(100);
    expect(meter.llmCalls).toBe(1);
  });

  test("a meter built as a literal is unsettled until settled", () => {
    const meter = { tokens: 0, cost: 0 };
    applyRunSpend(meter, { tokens: 5, cost: 0 });
    settleRunMeter(meter);
    applyRunSpend(meter, { tokens: 5, cost: 0 });
    expect(meter.tokens).toBe(5);
  });
});

describe("run budget meter — cumulative prompt-cache tokens", () => {
  test("accumulates cacheReadTokens and cacheWriteTokens across applyRunSpend calls while preserving lastCacheReadTokens", () => {
    const meter = makeRunBudgetMeter();
    noteCacheRead(meter, { cacheReadInputTokens: 512 });

    applyRunSpend(meter, { tokens: 100, cost: 0.01, cacheReadTokens: 200, cacheWriteTokens: 50, llmCalls: 1 });
    applyRunSpend(meter, { tokens: 120, cost: 0.02, cacheReadTokens: 300, cacheWriteTokens: 25, llmCalls: 1 });
    applyRunSpend(meter, { tokens: 80, cost: 0.01, llmCalls: 1 });

    expect(meter.cacheReadTokens).toBe(500);
    expect(meter.cacheWriteTokens).toBe(75);
    expect(meter.lastCacheReadTokens).toBe(512);
    expect(meter.tokens).toBe(300);
    expect(meter.llmCalls).toBe(3);
  });

  test("ignores cache token fields after settleRunMeter", () => {
    const meter = makeRunBudgetMeter();
    applyRunSpend(meter, { tokens: 100, cost: 0.01, cacheReadTokens: 150, cacheWriteTokens: 40 });
    settleRunMeter(meter);
    applyRunSpend(meter, { tokens: 50, cost: 0.01, cacheReadTokens: 999, cacheWriteTokens: 888 });
    expect(meter.cacheReadTokens).toBe(150);
    expect(meter.cacheWriteTokens).toBe(40);
  });

  test("usageSpend, addTokenSpend, and tokenSpendOf carry cumulative cache tokens", () => {
    const a = usageSpend({
      totalTokens: 100,
      inputTokens: 80,
      outputTokens: 20,
      estimatedCost: 0.01,
      cacheReadInputTokens: 60,
      cacheCreationInputTokens: 20,
    });
    const b = usageSpend({
      totalTokens: 50,
      inputTokens: 40,
      outputTokens: 10,
      estimatedCost: 0.005,
      cacheReadInputTokens: 30,
    });
    const sum = addTokenSpend(a, b);
    expect(sum.cacheReadTokens).toBe(90);
    expect(sum.cacheWriteTokens).toBe(20);
    expect(tokenSpendOf(sum)).toMatchObject({ cacheReadTokens: 90, cacheWriteTokens: 20 });
  });
});
