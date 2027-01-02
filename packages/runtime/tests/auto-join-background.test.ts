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
import { makeChildAgents, toBackgroundChildrenJoiner } from "../src/child-agents.js";
import { startRun } from "../src/engine/start-run.js";
import { RunController } from "../src/run-controller.js";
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

  it("reconciles settled vs live children on steer pause and never drops children that finish while parent handles steer", async () => {
    const reg = makeChildAgents();
    const joiner = toBackgroundChildrenJoiner(reg);
    const parentCtl = new RunController(new AbortController());
    const docsCtl = new RunController(new AbortController());
    const airbnbCtl = new RunController(new AbortController());

    reg.register({ id: "p.docs-1", name: "docs-explorer", task: "Explore docs", controller: docsCtl });
    reg.expectBackground("p.docs-1");
    reg.register({ id: "p.airbnb-2", name: "airbnb-kalamazoo", task: "Search airbnb", controller: airbnbCtl });
    reg.expectBackground("p.airbnb-2");

    // Simulate docs-explorer failing before user steering wakes auto-join
    // (even if release() hasn't removed it from live map yet).
    reg.finish({
      id: "p.docs-1",
      name: "docs-explorer",
      task: "Explore docs",
      status: "failed",
      error: "Verifier rejected output: missing citations",
      result: {
        subAgentName: "docs-explorer",
        success: false,
        summary: "Verifier rejected output: missing citations",
        tokensUsed: 120,
        stepsCompleted: 2,
        completionStatus: "failed",
      },
      startedAt: Date.now() - 40_000,
      finishedAt: Date.now() - 39_000,
    });

    const wakeSignal = Effect.async<void>((resume) => {
      const off = parentCtl.onSteeringQueued(() => resume(Effect.void));
      return Effect.sync(off);
    });

    const firstJoin = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(joiner.joinAll(wakeSignal));
        yield* Effect.sleep("20 millis");
        parentCtl.steer("actually focus on downtown options");
        const exit = yield* Fiber.await(fiber);
        return Exit.isSuccess(exit) ? exit.value : null;
      }),
    );

    expect(firstJoin).not.toBeNull();
    expect(firstJoin?.wokeBySteering).toBe(true);
    // Settled docs-explorer MUST be delivered in finished with truthful failed status + error,
    // and MUST NEVER appear in stillRunning.
    expect(firstJoin?.finished).toHaveLength(1);
    expect(firstJoin?.finished[0]).toMatchObject({
      id: "p.docs-1",
      name: "docs-explorer",
      status: "failed",
      success: false,
      error: "Verifier rejected output: missing citations",
    });
    expect(firstJoin?.stillRunning).toEqual([{ id: "p.airbnb-2", name: "airbnb-kalamazoo" }]);

    // Now airbnb-kalamazoo fails WHILE the parent is handling the user steer.
    reg.finish({
      id: "p.airbnb-2",
      name: "airbnb-kalamazoo",
      task: "Search airbnb",
      status: "failed",
      error: "Sub-agent stalled before producing deliverable (stall_deliverable)",
      result: {
        subAgentName: "airbnb-kalamazoo",
        success: false,
        summary: "",
        tokensUsed: 90,
        stepsCompleted: 3,
        completionStatus: "failed",
      },
      startedAt: Date.now() - 30_000,
      finishedAt: Date.now(),
    });

    // No background child is still running, yet airbnb-kalamazoo is undelivered —
    // pendingCount() MUST be 1 so auto-join runs and never drops airbnb-kalamazoo.
    expect(reg.runningBackground()).toBe(0);
    expect(joiner.pendingCount()).toBe(1);

    const secondJoin = await Effect.runPromise(joiner.joinAll());
    expect(secondJoin).not.toBeNull();
    expect(secondJoin?.stillRunning).toEqual([]);
    expect(secondJoin?.finished).toHaveLength(1);
    expect(secondJoin?.finished[0]).toMatchObject({
      id: "p.airbnb-2",
      name: "airbnb-kalamazoo",
      status: "failed",
      success: false,
      error: "Sub-agent stalled before producing deliverable (stall_deliverable)",
    });

    // Once drained, pendingCount() drops to 0 and joinAll() returns null.
    expect(joiner.pendingCount()).toBe(0);
    expect(await Effect.runPromise(joiner.joinAll())).toBeNull();
  }, 15_000);

  it("does not strand a background child in stillRunning if finish() lands before expectBackground()", async () => {
    const reg = makeChildAgents();
    const joiner = toBackgroundChildrenJoiner(reg);
    const ctl = new RunController(new AbortController());
    reg.register({ id: "p.fast-fail-1", name: "fast-fail", task: "Fast fail", controller: ctl });
    reg.finish({
      id: "p.fast-fail-1",
      name: "fast-fail",
      task: "Fast fail",
      status: "failed",
      error: "boom",
      result: {
        subAgentName: "fast-fail",
        success: false,
        summary: "boom",
        tokensUsed: 10,
        stepsCompleted: 1,
        completionStatus: "failed",
      },
      startedAt: Date.now() - 100,
      finishedAt: Date.now(),
    });
    reg.expectBackground("p.fast-fail-1");

    expect(reg.runningBackground()).toBe(0);
    expect(joiner.pendingCount()).toBe(1);
    const joined = await Effect.runPromise(joiner.joinAll());
    expect(joined?.stillRunning).toEqual([]);
    expect(joined?.finished).toHaveLength(1);
    expect(joined?.finished[0]).toMatchObject({
      id: "p.fast-fail-1",
      status: "failed",
      success: false,
      error: "boom",
    });
  }, 15_000);
});
