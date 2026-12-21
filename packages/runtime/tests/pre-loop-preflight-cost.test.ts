// Run: bun test packages/runtime/tests/pre-loop-preflight-cost.test.ts --timeout 15000
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Ref } from "effect";
import { CostService } from "@reactive-agents/cost";
import { estimatePreflightFloorCost, runPreLoopDispatch } from "../src/engine/phases/agent-loop/setup/pre-loop-dispatch.js";

describe("pre-loop-dispatch pre-flight floor cost", () => {
  it("computes a non-zero floor cost for priced models", () => {
    const cost = estimatePreflightFloorCost({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      taskText: "Summarize the quarterly architecture report and list open risks.",
      systemPrompt: "You are a concise engineering assistant.",
    });
    expect(cost).toBeGreaterThan(0);
  });

  it("falls back to 0 for unpriced or local models", () => {
    expect(
      estimatePreflightFloorCost({
        provider: "ollama",
        model: "some-unpriced-local-model",
        taskText: "Hello",
      }),
    ).toBe(0);
    expect(
      estimatePreflightFloorCost({
        provider: undefined,
        model: "claude-sonnet-4-6",
        taskText: "Hello",
      }),
    ).toBe(0);
  });

  it("passes a non-zero estimate to CostService.checkBudget for priced models", async () => {
    const seenEstimates: number[] = [];
    const costLayer = Layer.succeed(CostService, {
      routeToModel: () => Effect.succeed({ model: "claude-sonnet-4-6" } as any),
      checkCache: () => Effect.succeed(null),
      cacheResponse: () => Effect.void,
      compressPrompt: (prompt: string) => Effect.succeed({ compressed: prompt, savedTokens: 0 }),
      checkBudget: (estimatedCost: number) => {
        seenEstimates.push(estimatedCost);
        return Effect.void;
      },
      recordCost: () => Effect.void,
      getBudgetStatus: () =>
        Effect.succeed({
          currentSession: 0,
          currentDaily: 0,
          currentMonthly: 0,
          limits: { perRequest: 1, perSession: 5, daily: 25, monthly: 200 },
          percentUsedDaily: 0,
          percentUsedMonthly: 0,
        }),
      getReport: () =>
        Effect.succeed({
          period: "daily" as const,
          totalCost: 0,
          totalRequests: 0,
          cacheHits: 0,
          cacheMisses: 0,
          cacheHitRate: 0,
          savings: 0,
          costByTier: {},
          costByAgent: {},
          avgCostPerRequest: 0,
          avgLatencyMs: 0,
        }),
    });

    const makeNoopPhase = <N extends "guardrail" | "cost-route" | "strategy-select">(name: N) => ({
      name,
      skip: () => false,
      run: (ctx: any) => Effect.succeed(ctx),
    });

    await Effect.runPromise(
      runPreLoopDispatch({
        ctx: {
          taskId: "t1",
          agentId: "a1",
          sessionId: "s1",
          selectedModel: "claude-sonnet-4-6",
          metadata: {},
        } as any,
        task: {
          id: "t1",
          agentId: "a1",
          type: "generic",
          input: "Analyze the system design and propose three improvements.",
          metadata: {},
        } as any,
        config: {
          enableCostTracking: true,
          provider: "anthropic",
          defaultModel: "claude-sonnet-4-6",
          systemPrompt: "You are a helpful assistant.",
        } as any,
        deps: {
          config: {},
          task: {},
          hooks: { run: (_phase: string, _timing: string, ctx: any) => Effect.succeed(ctx) },
          eb: null,
          state: { cancelledTasks: Ref.unsafeMake(new Set<string>()) },
        } as any,
        resolvedCalibration: undefined,
        obs: null,
        isNormal: false,
        guardrail: makeNoopPhase("guardrail"),
        costRoute: makeNoopPhase("cost-route"),
        strategySelect: makeNoopPhase("strategy-select"),
      }).pipe(Effect.provide(costLayer)) as any,
    );

    expect(seenEstimates.length).toBe(1);
    expect(seenEstimates[0]!).toBeGreaterThan(0);
  });
});
