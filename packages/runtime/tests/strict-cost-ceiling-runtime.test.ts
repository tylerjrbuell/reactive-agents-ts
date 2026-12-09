// Run: bun test packages/runtime/tests/strict-cost-ceiling-runtime.test.ts --timeout 20000
/**
 * Strict cost ceiling, runtime arm (`.withBudget({ costLimit, strict: true })`, #307).
 *
 * The kernel arm (reasoning `strict-call-gate`) refuses a call it cannot price,
 * so a run that reaches `budget_exceeded` with zero model calls proves
 * `strict` crossed builder -> config -> `KernelInput.budgetLimits`; a run that
 * completes on a user-priced model proves the user's prices reached the gate
 * through the run layer's `PriceBook`.
 */
import { describe, expect, it } from "bun:test";
import { Effect, FiberRef } from "effect";
import { CurrentRunBudget, addRunSpend, makeRunBudgetMeter } from "@reactive-agents/reasoning";
import { ReactiveAgents } from "../src/index.js";
import { armRunBudget } from "../src/engine/run-budget-arm.js";
import { asBuilderState } from "../src/__tests__/_helpers.js";
import { buildLightRuntimeConfig } from "../src/runtime.js";
import { childBudgetDecision, resolveChildBudget } from "../src/builder/build-effect/sub-agent-strict-budget.js";
import { foldChildMeter, spendOfChildResult } from "../src/builder/build-effect/child-spend-probe.js";
import { localAgentRuntimeOptions } from "../src/builder/build-effect/local-agent-tools.js";
import { inheritedSafetyRails } from "../src/builder/build-effect/sub-agent-executor.js";

const MODEL = "strict-test-model";

const strictAgent = (pricing: boolean) => {
  const b = ReactiveAgents.create()
    .withName("strict-ceiling")
    .withProvider("test")
    .withModel(MODEL)
    .withTestScenario([{ text: "FINAL ANSWER: done" }])
    .withBudget({ costLimit: 1, strict: true });
  return (pricing ? b.withModelPricing({ [MODEL]: { input: 1, output: 2 } }) : b).build();
};

describe("withBudget strict: builder and config", () => {
  it("strict + costLimit lands on the budget limits and the serialized config", () => {
    const b = ReactiveAgents.create().withBudget({ costLimit: 0.5, strict: true });
    expect(asBuilderState(b)._budgetLimits).toEqual({ costLimit: 0.5, strict: true });
    expect(b.toConfig().budget).toEqual({ costLimit: 0.5, strict: true });
  });

  it("strict without costLimit throws at the wither", () => {
    expect(() => ReactiveAgents.create().withBudget({ tokenLimit: 1000, strict: true })).toThrow(/costLimit/);
    expect(() => ReactiveAgents.create().withBudget({ strict: true })).toThrow(/costLimit/);
  });

  it("a non-strict budget serializes byte-identically (no `strict` key, also for strict: false)", () => {
    const plain = ReactiveAgents.create().withBudget({ costLimit: 0.5, warningRatio: 0.7 });
    const off = ReactiveAgents.create().withBudget({ costLimit: 0.5, warningRatio: 0.7, strict: false });
    expect(JSON.stringify(plain.toConfig())).toBe(JSON.stringify(off.toConfig()));
    expect(plain.toConfig().budget).toEqual({ costLimit: 0.5, warningRatio: 0.7 });
  });
});

describe("withBudget strict: reaches the kernel", () => {
  it("a strict run that cannot price its model is refused before any call (budget_exceeded)", async () => {
    const agent = await strictAgent(false);
    try {
      await expect(agent.run("say hi")).rejects.toThrow(/budget_exceeded: strict cost ceiling.*unknown-price-model/);
    } finally {
      await agent.dispose();
    }
  });

  it("the same run without strict is not refused (strict is the only difference)", async () => {
    const agent = await ReactiveAgents.create()
      .withName("not-strict")
      .withProvider("test")
      .withModel(MODEL)
      .withTestScenario([{ text: "FINAL ANSWER: done" }])
      .withBudget({ costLimit: 1 })
      .build();
    try {
      const result = await agent.run("say hi");
      expect(result.success).toBe(true);
    } finally {
      await agent.dispose();
    }
  });

  it("a user-priced model is NOT refused under strict (user prices reach the gate's PriceBook)", async () => {
    const agent = await strictAgent(true);
    try {
      const result = await agent.run("say hi");
      expect(result.success).toBe(true);
    } finally {
      await agent.dispose();
    }
  });
});

describe("withBudget strict: sub-agent child budget", () => {
  it("a strict parent gives the child a strict ceiling of its remaining allowance", () => {
    expect(childBudgetDecision({ costLimit: 1, strict: true }, 0.25)).toEqual({
      budgetLimits: { costLimit: 0.75, strict: true },
    });
  });

  it("a spent allowance refuses the spawn instead of starting the child", () => {
    const d = childBudgetDecision({ costLimit: 1, strict: true }, 1);
    expect(d.budgetLimits).toBeUndefined();
    expect(d.refusal).toContain("strict cost ceiling");
    expect(childBudgetDecision({ costLimit: 1, strict: true }, 1.5).refusal).toBeDefined();
  });

  it("a parent without a strict ceiling leaves the child unchanged", () => {
    expect(childBudgetDecision(null, 5)).toEqual({});
    expect(childBudgetDecision({ costLimit: 1 }, 5)).toEqual({});
    expect(childBudgetDecision({ tokenLimit: 10, strict: true }, 5)).toEqual({});
  });

  it("derives the allowance from the spawning agent's limits and its live run meter", async () => {
    const decide = (limits: { costLimit: number; strict?: boolean }) =>
      Effect.runPromise(
        armRunBudget(
          () =>
            Effect.gen(function* () {
              yield* addRunSpend({ tokens: 10, cost: 0.4 });
              return yield* Effect.scoped(resolveChildBudget(limits));
            }),
          limits,
        )({ id: "t" }),
      );
    // A reserving decision also carries `release` (returns the reservation when the child's spend folds).
    const strict = await decide({ costLimit: 1, strict: true });
    expect(strict).toMatchObject({ budgetLimits: { costLimit: 0.6, strict: true } });
    expect(typeof strict.release).toBe("function");
    expect(await decide({ costLimit: 1 })).toEqual({});
    // A child's ceiling is its own: a grandchild is capped by the CHILD's remaining allowance.
    const child = strict.budgetLimits;
    expect(await Effect.runPromise(Effect.scoped(resolveChildBudget(child)))).toMatchObject({
      budgetLimits: { costLimit: 0.6, strict: true },
    });
  });

  it("the child's budget and the parent's user prices reach the child's light runtime config", () => {
    const opts = localAgentRuntimeOptions(
      { name: "kid", systemPrompt: "x" } as Parameters<typeof localAgentRuntimeOptions>[0],
      { parentPricingRegistry: { [MODEL]: { input: 1, output: 2 } } },
      { childAgentId: "sub-kid-1", budgetLimits: { costLimit: 0.75, strict: true } },
    );
    expect(opts.budgetLimits).toEqual({ costLimit: 0.75, strict: true });
    expect(opts.pricingRegistry).toEqual({ [MODEL]: { input: 1, output: 2 } });
    expect(buildLightRuntimeConfig(opts).budgetLimits).toEqual({ costLimit: 0.75, strict: true });
    expect(inheritedSafetyRails({}).pricingRegistry).toBeUndefined();
  });

  it("a spawned child runs under the strict ceiling and prices with the parent's user prices", async () => {
    const filler = "prime the delegation run with a long preamble. ".repeat(6);
    const agent = await ReactiveAgents.create()
      .withName("strict-deleg")
      .withProvider("test")
      .withModel(MODEL)
      .withModelPricing({ [MODEL]: { input: 1, output: 2 } })
      .withBudget({ costLimit: 1, strict: true })
      .withDynamicSubAgents({ maxIterations: 2, maxRecursionDepth: 2 })
      .withTools()
      .withTestScenario([
        { match: "STRICT_ROOT_TRIGGER", toolCall: { name: "spawn-agent", args: { task: "CHILDWORK do it", name: "kid" } } },
        { match: "CHILDWORK", text: "child done" },
        { text: "Done." },
      ])
      .build();
    const taskIds = new Set<string>();
    await agent.subscribe((event) => {
      if (event._tag === "LLMRequestCompleted") taskIds.add(event.taskId);
    });
    try {
      const result = await agent.run(`${filler} STRICT_ROOT_TRIGGER: begin.`);
      expect(result.success).toBe(true);
      // The parent's task plus the child's own task: the child was neither refused nor unpriced.
      expect(taskIds.size).toBeGreaterThanOrEqual(2);
    } finally {
      await agent.dispose();
    }
  });

  it("a child's unpriced spend keeps the parent's cost incomplete once folded", async () => {
    const meter = makeRunBudgetMeter();
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        yield* foldChildMeter(spendOfChildResult({ tokensUsed: 5, cost: 0.1 }));
        const afterPriced = (yield* FiberRef.get(CurrentRunBudget))?.costComplete;
        yield* foldChildMeter(spendOfChildResult({ tokensUsed: 5, cost: 0, costComplete: false }));
        yield* foldChildMeter(spendOfChildResult({ tokensUsed: 5, cost: 0.2 }));
        return { afterPriced, final: { ...(yield* FiberRef.get(CurrentRunBudget)) } };
      }).pipe(Effect.locally(CurrentRunBudget, meter)),
    );
    expect(out.afterPriced).toBeUndefined();
    expect(out.final.costComplete).toBe(false);
    expect(out.final.cost).toBeCloseTo(0.3, 10);
  });
});
