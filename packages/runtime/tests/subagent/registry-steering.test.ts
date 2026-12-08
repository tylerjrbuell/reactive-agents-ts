// Run: bun run repo test packages/runtime/tests/subagent/registry-steering.test.ts
//
// Pins: a running sub-agent is registered in its spawning run's registry, and
// the parent's RunHandle can list it (children()) and control it (child(id):
// steer / stop / pause / resume / status). Zero tokens: the scripted test
// provider answers every call.
//
// Red-on-cut: (1) make makeChildController.drainSteering return [] and the
// steer test fails (the child never sees the text); (2) drop `release()` in
// startChildRun's `leave` and the "registry empties" assertions fail.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { rootContext } from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { ReactiveAgents } from "../../src/builder.js";
import { childAgentsSlot, makeChildAgents } from "../../src/child-agents.js";
import { startChildRun } from "../../src/builder/build-effect/child-run.js";
import { startSubAgentTask, type SubAgentExecutorDeps } from "../../src/builder/build-effect/sub-agent-executor.js";
import type { RunHandle } from "../../src/run-controller.js";
import type { AgentStreamEvent } from "../../src/stream-types.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Probe = { onCall: (n: number) => void };

const probeTool = (probe: Probe) => {
  let calls = 0;
  return {
    definition: {
      name: "probe-tool",
      description: "Reads a probe value.",
      parameters: [{ name: "input", type: "string" as const, description: "Input", required: false }],
      riskLevel: "low" as const,
      requiresApproval: false,
      timeoutMs: 5_000,
      source: "function" as const,
    },
    handler: () =>
      Effect.gen(function* () {
        calls += 1;
        probe.onCall(calls);
        yield* Effect.sleep("50 millis");
        return "probe ok";
      }),
  };
};

const buildAgent = (probe: Probe) =>
  ReactiveAgents.create()
    .withName("registry-parent")
    .withProvider("test")
    .withModel("test-model")
    .withDynamicSubAgents({ maxIterations: 6 })
    .withTools({ tools: [probeTool(probe)] })
    .withReasoning({ defaultStrategy: "reactive" })
    .withTestScenario([
      { match: "PARENTMARK", toolCall: { name: "spawn-agent", args: { task: "CHILDWORK do the probing", name: "worker" } } },
      { match: "CHILDWORK", toolCall: { name: "probe-tool", args: { input: "a" } } },
      { match: "CHILDWORK", toolCall: { name: "probe-tool", args: { input: "b" } } },
      { match: "CHILDWORK", text: "FINAL ANSWER: child done" },
      { text: "FINAL ANSWER: parent done" },
    ] as never)
    .build();

const drive = async (handle: RunHandle): Promise<AgentStreamEvent[]> => {
  const events: AgentStreamEvent[] = [];
  for await (const e of handle) events.push(e);
  return events;
};

const subscribeExchanges = async (agent: Awaited<ReturnType<typeof buildAgent>>): Promise<string[]> => {
  const exchanges: string[] = [];
  await agent.subscribe("LLMExchangeEmitted" as never, ((e: { messages?: unknown }) => {
    exchanges.push(JSON.stringify(e.messages));
  }) as never);
  return exchanges;
};

describe("sub-agent registry and steering", () => {
  it("lists a running child, steers it into its next iteration, and empties on completion", async () => {
    const seen: { listed?: ReturnType<RunHandle["children"]>; receipt?: unknown; childId?: string } = {};
    const holder: { handle?: RunHandle } = {};
    const agent = await buildAgent({
      onCall: (n) => {
        if (n !== 1) return;
        const handle = holder.handle;
        seen.listed = handle?.children();
        const id = seen.listed?.[0]?.id;
        seen.childId = id;
        seen.receipt = id !== undefined ? handle?.child(id)?.steer("STEER-CHILD focus on b") : undefined;
      },
    });
    const bystander = await buildAgent({ onCall: () => undefined });
    try {
      const exchanges = await subscribeExchanges(agent);
      const bus: string[] = [];
      await agent.subscribe("UserSteeringApplied" as never, ((e: { runId: string }) => { bus.push(e.runId); }) as never);
      const started: Array<{ agentId: string; runId?: string; parentRunId?: string }> = [];
      await agent.subscribe("AgentStarted" as never, ((e: { agentId: string; runId?: string; parentRunId?: string }) => {
        started.push(e);
      }) as never);
      holder.handle = agent.runStream("Delegate PARENTMARK work to a sub-agent.");
      const events = await drive(holder.handle);

      // Registered while it ran: one live child, with its identity.
      expect(seen.listed).toHaveLength(1);
      const info = seen.listed?.[0];
      expect(info?.name).toBe("worker");
      expect(info?.task).toContain("CHILDWORK");
      expect(info?.status).toBe("running");
      expect(typeof info?.startedAt).toBe("number");
      // The steer was accepted and reached the child's NEXT model call, not an earlier one.
      expect(seen.receipt).toMatchObject({ accepted: true });
      const firstWith = exchanges.findIndex((m) => m.includes("STEER-CHILD"));
      expect(firstWith).toBeGreaterThan(0);
      expect(exchanges.slice(0, firstWith).some((m) => m.includes("STEER-CHILD"))).toBe(false);
      // It was applied to the child's run, not the parent's, so the parent has none left over.
      await sleep(25);
      const completed = events.find((e) => e._tag === "StreamCompleted");
      expect(completed?._tag === "StreamCompleted" && completed.unconsumedSteering).toBeFalsy();
      expect(bus.length).toBeGreaterThan(0);
      expect(events.some((e) => e._tag === "StreamCompleted" && bus.includes(String(e.taskId)))).toBe(false);
      // The registry id IS the child's run id: `<parent.runId>.<name>-<8hex>`, the one its
      // AgentStarted carries as `runId` (and its own children's `parentRunId`).
      expect(seen.childId).toMatch(/^[^.\s]+\.worker-[0-9a-f]{8}$/);
      expect(started.find((s) => s.agentId.includes("worker"))?.runId).toBe(seen.childId);
      expect(started.find((s) => s.agentId.includes("worker"))?.parentRunId).toBe(seen.childId?.split(".")[0]);
      // Entry removed on completion; a late steer is refused.
      expect(holder.handle.children()).toEqual([]);
      expect(holder.handle.child(seen.childId ?? "")).toBeUndefined();
      // An unrelated run cannot reach it by id.
      const other = bystander.runStream("PARENTMARK");
      expect(other.child(seen.childId ?? "")).toBeUndefined();
      expect(other.children()).toEqual([]);
      await other.return(undefined);
    } finally {
      await agent.dispose();
      await bystander.dispose();
    }
  }, 60_000);

  it("stop ends the child with a failed result and the parent carries on", async () => {
    const seen: { stopped?: boolean; status?: string } = {};
    const holder: { handle?: RunHandle } = {};
    const agent = await buildAgent({
      onCall: (n) => {
        if (n !== 1) return;
        const child = holder.handle?.child(holder.handle.children()[0]?.id ?? "");
        child?.stop("enough");
        seen.stopped = child !== undefined;
        seen.status = child?.status();
      },
    });
    try {
      const exchanges = await subscribeExchanges(agent);
      holder.handle = agent.runStream("Delegate PARENTMARK work to a sub-agent.");
      const events = await drive(holder.handle);
      expect(seen.stopped).toBe(true);
      expect(["stopped", "running"]).toContain(seen.status ?? "");
      // The parent got a failed SubAgentResult for the stopped child and still finished.
      expect(exchanges.some((m) => m.includes('Sub-agent \\"worker\\"') && m.includes("✗"))).toBe(true);
      expect(exchanges.some((m) => m.includes('Sub-agent \\"worker\\"') && m.includes("✓"))).toBe(false);
      expect(events.some((e) => e._tag === "StreamCompleted")).toBe(true);
      expect(holder.handle.children()).toEqual([]);
    } finally {
      await agent.dispose();
    }
  }, 60_000);
});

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

describe("startSubAgentTask: the spawn background primitive", () => {
  it("returns a live handle before the child ends; await yields the result stamped with the child id", async () => {
    const registry = makeChildAgents();
    const ctx = rootContext("parent-task", "parent");
    const deps = await makeDeps({ parentTestScenario: [{ text: "FINAL ANSWER: bg done", delayMs: 150 }] });
    const program = Effect.scoped(
      Effect.gen(function* () {
        const started = yield* startSubAgentTask({ task: "background job", name: "bgjob" }, deps);
        const live = registry.list().map((c) => c.name);
        const handle = started.handle;
        const result = yield* started.await;
        return { id: started.childId, handleId: handle?.id, live, result, after: registry.list() };
      }),
    ).pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry)));
    const out = await Effect.runPromise(program);
    expect(out.live).toEqual(["bgjob"]);
    expect(out.id).toMatch(/^parent-task\.bgjob-[0-9a-f]{8}$/);
    expect(out.handleId).toBe(out.id);
    expect(out.result.childId).toBe(out.id);
    expect(out.result.subAgentName).toBe("bgjob");
    expect(out.after).toEqual([]);
  }, 30_000);

  it("a refusal starts no child: no id, no registry entry", async () => {
    const registry = makeChildAgents();
    const ctx = { ...rootContext("parent-task", "parent"), depth: 5 };
    const deps = await makeDeps({ maxRecursionDepth: 1 });
    const out = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(startSubAgentTask({ task: "t", name: "deep" }, deps), (s) =>
          Effect.map(s.await, (result) => ({ id: s.childId, result })),
        ),
      ).pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry))),
    );
    expect(out.id).toBeUndefined();
    expect(out.result.success).toBe(false);
    expect(registry.list()).toEqual([]);
  });
});

describe("startChildRun: the background primitive", () => {
  it("returns before the child ends; awaiting the fiber yields its value; the entry then leaves", async () => {
    const registry = makeChildAgents();
    const ctx = rootContext("parent-task", "parent");
    const program = Effect.scoped(
      Effect.gen(function* () {
        const started = yield* startChildRun({
          name: "bg",
          task: "background work",
          taskId: "child-task",
          context: { ...ctx, depth: 1, agentId: "bg", runId: "parent-task.bg-0a1b2c3d" },
          effect: Effect.sleep("30 millis").pipe(Effect.as("child value")),
        });
        const whileRunning = registry.list().map((c) => c.name);
        const handle = registry.get(started.id);
        expect(started.id).toBe("parent-task.bg-0a1b2c3d");
        const value = yield* started.fiber.await;
        return { whileRunning, hadHandle: handle !== undefined, value, after: registry.list(), gone: registry.get(started.id) };
      }),
    ).pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry)));
    const out = await Effect.runPromise(program);
    expect(out.whileRunning).toEqual(["bg"]);
    expect(out.hadHandle).toBe(true);
    expect(out.value._tag).toBe("Success");
    expect(out.after).toEqual([]);
    expect(out.gone).toBeUndefined();
  });
});
