// Run: bun run repo test packages/runtime/tests/auto-join-background.test.ts
//
// TDD regression tests for Reactive Subagents Slice 1:
// 1. Parent spawns a background subagent and immediately yields WITHOUT calling
//    `manage-agents({ action: "await" })` -> harness auto-joins at 0 extra
//    polling iterations, does NOT kill the subagent prematurely, delivers its
//    settled output, and lets the parent synthesize its final answer.
// 2. Parent abort/timeout cleanly cancels in-flight subagents during auto-join
//    (no dangling fibers).
import { describe, expect, it } from "bun:test";
import { Effect, Exit, Fiber } from "effect";
import { rootContext } from "@reactive-agents/core";
import { getRunSlot } from "@reactive-agents/core/internal/run-scope";
import { backgroundChildrenSlot } from "@reactive-agents/reasoning";
import { ReactiveAgents } from "../src/builder.js";
import { makeChildAgents } from "../src/child-agents.js";
import { startRun } from "../src/engine/start-run.js";
import { startBackgroundSubAgent } from "../src/builder/build-effect/background-spawn.js";
import { type SubAgentExecutorDeps } from "../src/builder/build-effect/sub-agent-executor.js";

const makeDeps = async (over: Partial<SubAgentExecutorDeps>): Promise<SubAgentExecutorDeps> => ({
  parentProvider: "test",
  parentModel: "test-model",
  defaultMaxIter: 3,
  getParentToolService: () => null,
  mcpServers: [],
  parentReasoningOptions: undefined,
  parentEnableGuardrails: undefined,
  parentEnableObservability: undefined,
  parentObservabilityOptions: undefined,
  parentContextProfile: undefined,
  parentEnableCostTracking: undefined,
  parentTestScenario: undefined,
  parentAgentId: "parent",
  getParentContext: () => undefined,
  toolsMod: await import("@reactive-agents/tools"),
  ...over,
});

describe("Reactive subagents — harness-level auto-join", () => {
  it("auto-joins an in-flight background subagent when the parent yields without calling manage-agents await", async () => {
    const childProbe = {
      definition: {
        name: "child-probe",
        description: "A slow probe the child calls.",
        parameters: [{ name: "input", type: "string" as const, description: "input", required: true }],
        returnType: "string" as const,
        category: "custom" as const,
        riskLevel: "low" as const,
        timeoutMs: 5_000,
        requiresApproval: false,
        source: "function" as const,
      },
      handler: () => Effect.sleep("120 millis").pipe(Effect.as("probe complete")),
    };

    const agent = await ReactiveAgents.create()
      .withName("auto-join-parent")
      .withProvider("test")
      .withModel("test-model")
      .withDynamicSubAgents({ maxIterations: 4 })
      .withTools({ tools: [childProbe] })
      .withReasoning({ defaultStrategy: "reactive" })
      .withTestScenario([
        { match: "CHILD_AUTOJOIN", toolCall: { name: "child-probe", args: { input: "go" } } },
        { match: "CHILD_AUTOJOIN", text: "FINAL ANSWER: worker-payload-42" },
        { match: "PARENT_AUTOJOIN", toolCall: { name: "spawn-agent", args: { task: "CHILD_AUTOJOIN run probe", name: "worker-bg", background: true } } },
        { match: "PARENT_AUTOJOIN", text: "FINAL ANSWER: yielding while worker runs" },
        { match: "PARENT_AUTOJOIN", text: "FINAL ANSWER: synthesized worker result" },
      ] as never)
      .build();

    try {
      const exchanges: string[] = [];
      await agent.subscribe("LLMExchangeEmitted" as never, ((e: { messages?: unknown }) => {
        exchanges.push(JSON.stringify(e.messages));
      }) as never);
      const completed: { toolName: string }[] = [];
      await agent.subscribe("ToolCallCompleted" as never, ((e: { toolName: string }) => {
        completed.push(e);
      }) as never);

      const result = await agent.run("PARENT_AUTOJOIN coordinate worker-bg");
      expect(result.success).toBe(true);
      // Zero polling calls to manage-agents were issued.
      expect(completed.some((c) => c.toolName === "manage-agents")).toBe(false);
      // The worker's output was delivered into the parent's next turn by harness auto-join.
      expect(exchanges.some((m) => m.includes("worker-payload-42"))).toBe(true);
      // Parent woke once and synthesized its final answer.
      expect(result.output).toContain("synthesized worker result");
    } finally {
      await agent.dispose();
    }
  }, 30_000);

  it("cleanly cancels in-flight background subagents when the parent run is interrupted during auto-join", async () => {
    const deps = await makeDeps({
      parentTestScenario: [{ text: "FINAL ANSWER: never finishes", delayMs: 10_000 }],
    });
    const registry = makeChildAgents();

    const program = Effect.gen(function* () {
      const joiner = yield* getRunSlot(backgroundChildrenSlot);
      expect(joiner).not.toBeNull();

      yield* startBackgroundSubAgent(
        { task: "slow background work", name: "slow-worker" },
        deps,
      );
      expect(registry.runningBackground()).toBe(1);

      // Blocks in harness auto-join until parent fiber is interrupted.
      return yield* joiner!.joinAll();
    }).pipe(startRun({ context: rootContext("auto-join-abort", "parent"), state: { childAgents: registry } }));

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(program);
        yield* Effect.sleep("80 millis");
        expect(registry.runningBackground()).toBe(1);
        return yield* Fiber.interrupt(fiber);
      }),
    );

    expect(Exit.isInterrupted(exit)).toBe(true);
    // Scope finalizer closed the lifetime scope and stopped the in-flight worker cleanly.
    expect(registry.runningBackground()).toBe(0);
    expect(registry.list()).toHaveLength(0);
    const ended = registry.finished();
    expect(ended).toHaveLength(1);
    expect(ended[0]?.status).toBe("stopped");
  }, 15_000);
});
