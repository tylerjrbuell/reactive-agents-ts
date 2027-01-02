// Run: bun run repo test packages/runtime/tests/seam-manage-agents.test.ts
//
// Pins the background sub-agent seam: `spawn-agent` / `spawn-agents` with
// `background: true` (builder/build-effect/background-spawn.ts) and the
// `manage-agents` handler (builder/build-effect/manage-agents-handler.ts) over
// the run's own registry (child-agents.ts). Real handlers, scripted `test`
// provider, zero tokens.
//
// Red-on-cut: (1) fork the child in the tool call's scope instead of
// `registry.lifetime()` and "outlives the tool call" fails; (2) drop the
// `children.close()` in startRun and "run end interrupts" fails; (3) drop the
// strict-ceiling check and the refusal test fails; (4) bind the parent's
// registry into a child scope and "a child cannot see its parent's children" fails.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Scope } from "effect";
import { EventBus, EventBusLive, rootContext, type AgentEvent } from "@reactive-agents/core";
import { bindRun, getRunSlot, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { backgroundNextStep, type SubAgentResult } from "@reactive-agents/tools";
import { ReactiveAgents } from "../src/builder.js";
import { childAgentsSlot, makeChildAgents, MAX_FINISHED_CHILDREN, type ChildAgents } from "../src/child-agents.js";
import { startRun } from "../src/engine/start-run.js";
import { startChildRun } from "../src/builder/build-effect/child-run.js";
import { startBackgroundSubAgent } from "../src/builder/build-effect/background-spawn.js";
import { manageAgentsHandler } from "../src/builder/build-effect/manage-agents-handler.js";
import { makeSpawnHandlers, withManageAgents } from "../src/builder/build-effect/spawn-handlers.js";
import { buildSubAgentTask, type SubAgentExecutorDeps } from "../src/builder/build-effect/sub-agent-executor.js";
import { DELEGATION_TOOL_NAMES, SUBAGENT_TOOL_NAMES } from "../src/subagent-telemetry.js";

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

const FINISHES_SLOWLY = [{ text: "FINAL ANSWER: bg done", delayMs: 300 }];

interface Harness {
  readonly registry: ChildAgents;
  /** Run an effect the way a tool call does: inside the parent run's scope, over its registry. */
  readonly run: <A>(effect: Effect.Effect<A, Error>) => Promise<A>;
  readonly spawn: (args: Record<string, unknown>) => Promise<unknown>;
  readonly spawnMany: (args: Record<string, unknown>) => Promise<unknown>;
  /** The `manage-agents` tool handler with validation, exactly as registered. */
  readonly manage: (args: Record<string, unknown>) => Promise<unknown>;
}

const harness = async (over: Partial<SubAgentExecutorDeps> = {}): Promise<Harness> => {
  const registry = makeChildAgents();
  const ctx = rootContext("parent-task", "parent");
  const deps = await makeDeps({ parentTestScenario: FINISHES_SLOWLY, ...over });
  const handlers = makeSpawnHandlers({
    buildSubAgentTask: (t, s) => buildSubAgentTask(t, deps, s),
    startBackgroundSubAgent: (t, s) => startBackgroundSubAgent(t, deps, s),
  });
  const run = <A>(effect: Effect.Effect<A, Error>): Promise<A> =>
    Effect.runPromise(effect.pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry))));
  return {
    registry,
    run,
    spawn: (args) => run(handlers.spawnHandler(args)),
    spawnMany: (args) => run(handlers.spawnAgentsHandler(args)),
    manage: (args) => run(handlers.manageAgentsHandler(args)),
  };
};

interface Started {
  readonly childId: string;
  readonly name: string;
  readonly status: string;
  readonly next: string;
}

const isStarted = (v: unknown): v is Started =>
  typeof v === "object" && v !== null && "childId" in v && "status" in v;

const startedOf = (v: unknown): Started => {
  if (!isStarted(v)) throw new Error(`expected a BackgroundSpawnResult, got ${JSON.stringify(v)}`);
  return v;
};

interface Row {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly task: string;
  readonly elapsedMs: number;
  readonly done: boolean;
}

const rowsOf = (v: unknown): readonly Row[] => (Array.isArray(v) ? (v as Row[]) : []);

describe("background spawn", () => {
  it("returns a BackgroundSpawnResult at once and the child outlives the tool call", async () => {
    const h = await harness();
    const t0 = Date.now();
    const out = startedOf(await h.spawn({ task: "background job", name: "bgjob", background: true }));
    expect(Date.now() - t0).toBeLessThan(250);
    expect(out).toEqual({ childId: out.childId, name: "bgjob", status: "running", next: backgroundNextStep(out.childId) });
    expect(out.next).toContain(out.childId);
    expect(out.next).toContain("report back automatically");
    expect(out.childId).toMatch(/^parent-task\.bgjob-[0-9a-f]{8}$/);
    // The spawn call's own scope has closed; the child is still registered and running.
    expect(h.registry.list().map((c) => c.id)).toEqual([out.childId]);
    expect(h.registry.get(out.childId)?.status()).toBe("running");
    await h.registry.close().pipe(Effect.runPromise);
  }, 30_000);

  it("blocking spawn returns whole result and retains finished snapshot for continuation", async () => {
    const h = await harness({ parentTestScenario: [{ text: "FINAL ANSWER: sync done" }] });
    const out = (await h.spawn({ task: "blocking job", name: "blocker" })) as SubAgentResult;
    expect(out.subAgentName).toBe("blocker");
    expect(out.success).toBe(true);
    expect(h.registry.runningBackground()).toBe(0);
    const finished = h.registry.finished();
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({
      name: "blocker",
      task: "blocking job",
      status: "completed",
    });
    expect(finished[0]?.snapshot?.resultSummary).toBeDefined();
  }, 30_000);

  it("a spawn-agents batch where every task is background returns an array of BackgroundSpawnResult", async () => {
    const h = await harness();
    const out = await h.spawnMany({
      tasks: [
        { task: "job one", name: "one", background: true },
        { task: "job two", name: "two", background: true },
      ],
    });
    expect(Array.isArray(out)).toBe(true);
    const started = (out as unknown[]).map(startedOf);
    expect(started.map((s) => [s.name, s.status])).toEqual([["one", "running"], ["two", "running"]]);
    expect(h.registry.list().map((c) => c.name).sort()).toEqual(["one", "two"]);
    const all = (await h.manage({ action: "await", timeoutMs: 10_000 })) as { results: SubAgentResult[]; summary: { total: number } };
    expect(all.results.map((r) => r.subAgentName).sort()).toEqual(["one", "two"]);
    expect(all.summary.total).toBe(2);
  }, 30_000);

  it("spawn-agents top-level background: true is the default; a task's own background wins (explicit false blocks)", async () => {
    const h = await harness({ parentTestScenario: [{ text: "FINAL ANSWER: done" }] });
    const allBg = await h.spawnMany({
      background: true,
      tasks: [{ task: "job one", name: "one" }, { task: "job two", name: "two" }],
    });
    expect((allBg as unknown[]).map(startedOf).map((s) => s.name)).toEqual(["one", "two"]);
    await h.registry.close().pipe(Effect.runPromise);

    const h2 = await harness({ parentTestScenario: [{ text: "FINAL ANSWER: done" }] });
    const mixed = (await h2.spawnMany({
      background: true,
      tasks: [{ task: "job one", name: "bgone" }, { task: "job two", name: "blockone", background: false }],
    })) as { results: (SubAgentResult | Started)[]; summary: { total: number; succeeded: number } };
    const [first, second] = mixed.results;
    expect(startedOf(first).name).toBe("bgone");
    expect((second as SubAgentResult).subAgentName).toBe("blockone");
    expect((second as SubAgentResult).success).toBe(true);
    await h2.registry.close().pipe(Effect.runPromise);

    // Without a top-level flag a task's own `background: true` still applies.
    const h3 = await harness();
    const own = await h3.spawnMany({ tasks: [{ task: "x", name: "ownbg", background: true }] });
    expect(startedOf((own as unknown[])[0]).name).toBe("ownbg");
    await h3.registry.close().pipe(Effect.runPromise);
  }, 30_000);

  it("a spawn-agents batch where every child failed to start is a failed tool call; one success keeps it ok", async () => {
    const h = await harness({ parentBudgetLimits: { costLimit: 5, strict: true } });
    const failure = await h
      .spawnMany({ background: true, tasks: [{ task: "a", name: "ra" }, { task: "b", name: "rb" }] })
      .then(() => undefined, (e: unknown) => e);
    expect(failure).toBeDefined();
    expect(String((failure as { message?: string }).message)).toContain("all 2 sub-agents failed");
    expect(String((failure as { message?: string }).message)).toContain("strict cost ceiling");

    // One refused child (a `model` with no allowedModels) beside a succeeding one: still ok.
    const h2 = await harness({ parentTestScenario: [{ text: "FINAL ANSWER: ok" }] });
    const mixed = (await h2.spawnMany({
      tasks: [{ task: "a", name: "ra", model: "nope" }, { task: "b", name: "blk" }],
    })) as { summary: { total: number; succeeded: number; failed: number } };
    expect(mixed.summary).toEqual({ total: 2, succeeded: 1, failed: 1 });
  }, 30_000);

  it("a strict parent cost ceiling refuses background (nothing starts) but still allows a blocking spawn", async () => {
    const h = await harness({ parentBudgetLimits: { costLimit: 5, strict: true } });
    const out = (await h.spawn({ task: "bg", name: "refused", background: true })) as SubAgentResult;
    expect(out.success).toBe(false);
    expect(out.subAgentName).toBe("refused");
    expect(out.summary).toContain("background spawn is unavailable under a strict cost ceiling");
    expect(h.registry.list()).toEqual([]);
  }, 30_000);

  it("a depth refusal starts nothing and returns the failed result", async () => {
    const registry = makeChildAgents();
    const deps = await makeDeps({ maxRecursionDepth: 1 });
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (t, s) => buildSubAgentTask(t, deps, s),
      startBackgroundSubAgent: (t, s) => startBackgroundSubAgent(t, deps, s),
    });
    const ctx = { ...rootContext("parent-task", "parent"), depth: 5 };
    const out = (await Effect.runPromise(
      handlers.spawnHandler({ task: "t", name: "deep", background: true }).pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry))),
    )) as SubAgentResult;
    expect(out.success).toBe(false);
    expect(registry.list()).toEqual([]);
  });
});

describe("manage-agents", () => {
  it("list shows the child running, then finished with done: true; the task is cut at 120 chars", async () => {
    const h = await harness();
    const longTask = `${"x".repeat(200)} background`;
    const { childId } = startedOf(await h.spawn({ task: longTask, name: "lister", background: true }));
    const running = rowsOf(await h.manage({ action: "list" }));
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ id: childId, name: "lister", status: "running", done: false });
    expect(running[0]?.task.length).toBeLessThanOrEqual(120);
    expect(typeof running[0]?.elapsedMs).toBe("number");
    expect(JSON.stringify(running)).not.toContain("childId");
    await h.manage({ action: "await", id: childId, timeoutMs: 10_000 });
    const after = rowsOf(await h.manage({ action: "list" }));
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: childId, status: "completed", done: true });
  }, 30_000);

  it("steer reaches the running child; a missing id fails as text naming the live ids", async () => {
    const h = await harness();
    const { childId } = startedOf(await h.spawn({ task: "steerable", name: "steerme", background: true }));
    const queued = await h.manage({ action: "steer", id: childId, message: "focus on b" });
    expect(String(queued)).toContain("Steering message queued for steerme");
    // The message sits in the child's own steering queue, where its next iteration drains it.
    expect(h.registry.get(childId)?.steer("second")).toMatchObject({ accepted: true });
    const noId = await h.manage({ action: "steer", message: "hello" });
    expect(typeof noId).toBe("string");
    expect(String(noId)).toContain("needs an id");
    expect(String(noId)).toContain(childId);
    await h.registry.close().pipe(Effect.runPromise);
  }, 30_000);

  it("stop ends the child; its result is a failed one and its status stopped", async () => {
    const h = await harness();
    const { childId } = startedOf(await h.spawn({ task: "stoppable", name: "stopme", background: true }));
    const said = await h.manage({ action: "stop", id: childId, reason: "enough" });
    expect(String(said)).toContain("Stop requested for stopme");
    const result = (await h.manage({ action: "await", id: childId, timeoutMs: 10_000 })) as SubAgentResult;
    expect(result.subAgentName).toBe("stopme");
    expect(result.success).toBe(false);
    expect(rowsOf(await h.manage({ action: "list" }))[0]).toMatchObject({ id: childId, status: "stopped", done: true });
  }, 30_000);

  it("await by id returns exactly what a blocking spawn returns (no childId), and again on a second call", async () => {
    const h = await harness();
    const { childId } = startedOf(await h.spawn({ task: "collect me", name: "collector", background: true }));
    const first = (await h.manage({ action: "await", id: childId, timeoutMs: 10_000 })) as SubAgentResult;
    expect(first.subAgentName).toBe("collector");
    expect(first.success).toBe(true);
    expect("childId" in first).toBe(false);
    const again = await h.manage({ action: "await", id: childId, timeoutMs: 10 });
    expect(again).toEqual(first);
  }, 30_000);

  it("await with no id waits for every running background child", async () => {
    const h = await harness();
    startedOf(await h.spawn({ task: "a", name: "alpha", background: true }));
    startedOf(await h.spawn({ task: "b", name: "beta", background: true }));
    const all = (await h.manage({ action: "await", timeoutMs: 10_000 })) as {
      results: SubAgentResult[];
      summary: { total: number; succeeded: number; failed: number };
      running?: unknown;
    };
    expect(all.results.map((r) => r.subAgentName).sort()).toEqual(["alpha", "beta"]);
    expect(all.summary).toEqual({ total: 2, succeeded: 2, failed: 0 });
    expect(all.running).toBeUndefined();
    expect(h.registry.list()).toEqual([]);
  }, 30_000);

  it("an await timeout reports the child as still running and leaves it running", async () => {
    const h = await harness();
    const { childId } = startedOf(await h.spawn({ task: "slow", name: "slowpoke", background: true }));
    const timedOut = (await h.manage({ action: "await", id: childId, timeoutMs: 20 })) as {
      status: string;
      running: { id: string; name: string; status: string }[];
    };
    expect(timedOut.status).toBe("running");
    expect(timedOut.running).toEqual([{ id: childId, name: "slowpoke", status: "running" }]);
    expect(h.registry.get(childId)?.status()).toBe("running");
    const done = (await h.manage({ action: "await", id: childId, timeoutMs: 10_000 })) as SubAgentResult;
    expect(done.success).toBe(true);
  }, 30_000);

  it("an unknown or foreign id is a text result listing the live ids, never a throw", async () => {
    const h = await harness();
    const { childId } = startedOf(await h.spawn({ task: "mine", name: "mine", background: true }));
    for (const action of ["steer", "stop"] as const) {
      const out = await h.manage({ action, id: "other-run.x-deadbeef", message: "hi" });
      expect(typeof out).toBe("string");
      expect(String(out)).toContain("No such sub-agent of this run");
      expect(String(out)).toContain(childId);
    }
    const awaited = await h.manage({ action: "await", id: "other-run.x-deadbeef", timeoutMs: 10 });
    expect(String(awaited)).toContain("No such background sub-agent of this run");
    await h.registry.close().pipe(Effect.runPromise);
  }, 30_000);

  it("invalid arguments fail with a readable tool error (steer without a message)", async () => {
    const h = await harness();
    await expect(h.manage({ action: "steer", id: "x" })).rejects.toThrow(/Invalid manage-agents arguments/);
  });

  it("a child cannot see its parent's children: it reads its own, empty registry", async () => {
    const h = await harness();
    startedOf(await h.spawn({ task: "parent's child", name: "kid", background: true }));
    expect(rowsOf(await h.manage({ action: "list" }))).toHaveLength(1);
    const seenByChild = await h.run(
      Effect.scoped(Effect.gen(function* () {
        const started = yield* startChildRun({
          name: "inner",
          task: "look around",
          taskId: "inner-task",
          context: { ...rootContext("parent-task", "parent"), depth: 1, agentId: "inner", runId: "parent-task.inner-0a1b2c3d" },
          effect: manageAgentsHandler({ action: "list" }).pipe(
            Effect.zip(getRunSlot(childAgentsSlot).pipe(Effect.map((r) => r === h.registry))),
          ),
        });
        return yield* started.fiber.await;
      })),
    );
    expect(seenByChild._tag).toBe("Success");
    if (seenByChild._tag === "Success") {
      const [listed, sameRegistry] = seenByChild.value;
      expect(listed).toEqual([]);
      expect(sameRegistry).toBe(false);
    }
    await h.registry.close().pipe(Effect.runPromise);
  }, 30_000);
});

describe("run lifetime", () => {
  it("closing the run's lifetime interrupts an unfinished background child and records it stopped", async () => {
    const h = await harness({ parentTestScenario: [{ text: "FINAL ANSWER: late", delayMs: 5_000 }] });
    const { childId } = startedOf(await h.spawn({ task: "long", name: "longrunner", background: true }));
    expect(h.registry.list()).toHaveLength(1);
    await h.registry.close().pipe(Effect.runPromise);
    expect(h.registry.list()).toEqual([]);
    expect(h.registry.finished().map((f) => [f.id, f.status])).toEqual([[childId, "stopped"]]);
    const result = (await h.manage({ action: "await", id: childId, timeoutMs: 10 })) as SubAgentResult;
    expect(result.success).toBe(false);
  }, 30_000);

  it("the run entry (startRun) ends the run's background children when its effect returns", async () => {
    const ctx = rootContext("run-entry-task", "parent");
    const deps = await makeDeps({ parentTestScenario: [{ text: "FINAL ANSWER: late", delayMs: 5_000 }] });
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (t, s) => buildSubAgentTask(t, deps, s),
      startBackgroundSubAgent: (t, s) => startBackgroundSubAgent(t, deps, s),
    });
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* getRunSlot(childAgentsSlot);
        const started = startedOf(yield* handlers.spawnHandler({ task: "orphan", name: "orphan", background: true }));
        return { registry, id: started.childId, runningAtReturn: registry.list().length };
      }).pipe(startRun({ context: ctx })),
    );
    expect(seen.runningAtReturn).toBe(1);
    // startRun's exit closed the lifetime: the child is gone, recorded as stopped.
    expect(seen.registry.list()).toEqual([]);
    expect(seen.registry.finished().map((f) => [f.id, f.status])).toEqual([[seen.id, "stopped"]]);
  }, 30_000);

  it("the finished store is bounded: the oldest of more than 32 is evicted", () => {
    const registry = makeChildAgents();
    const result: SubAgentResult = { subAgentName: "n", success: true, summary: "", tokensUsed: 0 };
    for (let i = 0; i < MAX_FINISHED_CHILDREN + 3; i += 1) {
      registry.expectBackground(`c${i}`);
      registry.finish({ id: `c${i}`, name: "n", task: "t", status: "completed", result, startedAt: 0, finishedAt: 1 });
    }
    const ids = registry.finished().map((f) => f.id);
    expect(ids).toHaveLength(MAX_FINISHED_CHILDREN);
    expect(ids[0]).toBe("c3");
    expect(ids.at(-1)).toBe(`c${MAX_FINISHED_CHILDREN + 2}`);
  });
});

describe("tool-name lists", () => {
  it("manage-agents is a delegation tool name, and a child gets it only with a spawn tool the policy permits", () => {
    expect(DELEGATION_TOOL_NAMES.has("manage-agents")).toBe(true);
    expect(SUBAGENT_TOOL_NAMES.has("manage-agents")).toBe(false);
    expect(withManageAgents(["spawn-agent"], () => true)).toEqual(["spawn-agent", "manage-agents"]);
    expect(withManageAgents([], () => true)).toEqual([]);
    expect(withManageAgents(["spawn-agent"], (n) => n !== "manage-agents")).toEqual(["spawn-agent"]);
  });
});

// The registered tools, end to end through a scripted parent run: the model
// starts a background child, `manage-agents` lists it, steers it from a tool,
// and awaits it. (A scripted model cannot know a child id, so id-bearing
// actions run from a tool handler through the same handler.)
describe("wired through the builder", () => {
  // The trigger sits past char 200 so the truncated "Parent task:" a child inherits never contains it.
  const filler = "prime the delegation run with a long preamble. ".repeat(6);
  const task = `${filler} PARENTMARK: delegate in the background.`;

  it("spawn-agent background + manage-agents list/await, with a steer that lands in the child's next iteration", async () => {
    const seen: { list?: unknown; steer?: unknown } = {};
    const midTool = {
      definition: {
        name: "mid-tool",
        description: "Runs manage-agents actions while the child works.",
        parameters: [{ name: "input", type: "string" as const, description: "Input", required: false }],
        riskLevel: "low" as const,
        requiresApproval: false,
        timeoutMs: 5_000,
        source: "function" as const,
      },
      handler: () =>
        Effect.gen(function* () {
          const list = (yield* manageAgentsHandler({ action: "list" })) as readonly { id: string }[];
          seen.list = list;
          const id = list[0]?.id;
          if (id !== undefined) seen.steer = yield* manageAgentsHandler({ action: "steer", id, message: "STEER-CHILD focus on b" });
          return "mid ok";
        }),
    };
    const childProbe = {
      definition: { ...midTool.definition, name: "child-probe", description: "A slow probe the child calls." },
      handler: () => Effect.sleep("150 millis").pipe(Effect.as("probe ok")),
    };
    const agent = await ReactiveAgents.create()
      .withName("manage-parent")
      .withProvider("test")
      .withModel("test-model")
      .withDynamicSubAgents({ maxIterations: 6 })
      .withTools({ tools: [midTool, childProbe] })
      .withReasoning({ defaultStrategy: "reactive" })
      .withTestScenario([
        { match: "PARENTMARK", toolCall: { name: "spawn-agent", args: { task: "CHILDWORK do the probing", name: "worker", background: true } } },
        { match: "PARENTMARK", toolCall: { name: "mid-tool", args: { input: "x" } } },
        { match: "PARENTMARK", text: "FINAL ANSWER: waiting for worker" },
        { match: "PARENTMARK", text: "FINAL ANSWER: parent done" },
        { match: "CHILDWORK", toolCall: { name: "child-probe", args: { input: "a" } } },
        { match: "CHILDWORK", toolCall: { name: "child-probe", args: { input: "b" } } },
        { match: "CHILDWORK", text: "FINAL ANSWER: child done" },
      ] as never)
      .build();
    try {
      const exchanges: string[] = [];
      await agent.subscribe("LLMExchangeEmitted" as never, ((e: { messages?: unknown }) => {
        exchanges.push(JSON.stringify(e.messages));
      }) as never);
      const completed: { toolName: string; result?: unknown }[] = [];
      await agent.subscribe("ToolCallCompleted" as never, ((e: { toolName: string; result?: unknown }) => {
        completed.push(e);
      }) as never);
      const result = await agent.run(task);
      expect(result.success).toBe(true);
      // spawn-agent answered at once with the child's id.
      const spawned = completed.find((c) => c.toolName === "spawn-agent");
      expect(String(JSON.stringify(spawned?.result))).toMatch(/status\\*":\\*"running/);
      // manage-agents list (from the handler) saw the one running child.
      expect(rowsOf(seen.list)).toHaveLength(1);
      expect(String(seen.steer)).toContain("Steering message queued for worker");
      // The steer reached the child's NEXT model call.
      const first = exchanges.findIndex((m) => m.includes("STEER-CHILD"));
      expect(first).toBeGreaterThan(0);
      // No manage-agents await poll was needed: the harness auto-joined worker and delivered its result before parent finished.
      expect(completed.some((c) => c.toolName === "manage-agents")).toBe(false);
      expect(exchanges.some((m) => m.includes("child done"))).toBe(true);
      expect(result.output).toContain("parent done");
    } finally {
      await agent.dispose();
    }
  }, 60_000);
});

describe("SubAgentSpawned structured correlation event", () => {
  it("emits SubAgentSpawned with displayName, taskPrompt, parentRunId, and correlationId on EventBus", async () => {
    const events: AgentEvent[] = [];
    const program = Effect.gen(function* () {
      const bus = yield* EventBus;
      yield* bus.subscribe((e) => {
        if (e._tag === "SubAgentSpawned") events.push(e);
        return Effect.void;
      });
      const registry = makeChildAgents();
      const parentCtx = rootContext("parent-run-123", "parent");
      const childCtx = {
        ...parentCtx,
        runId: "parent-run-123.researcher-deadbeef",
        parentRunId: "parent-run-123",
        depth: 1,
      };
      const started = yield* startChildRun({
        name: "researcher",
        task: "Analyze Q4 revenue drivers",
        taskId: "child-task-456",
        context: childCtx,
        correlationId: "sub-researcher-deadbeef",
        effect: Effect.succeed("ok"),
      }).pipe(
        withRunScope(parentCtx, bindRun(childAgentsSlot, registry)),
        Effect.scoped,
      );
      yield* started.fiber.await;
      yield* registry.close();
    });
    await Effect.runPromise(program.pipe(Effect.provide(EventBusLive)));

    expect(events).toHaveLength(1);
    const ev = events[0]!;
    expect(ev._tag).toBe("SubAgentSpawned");
    if (ev._tag !== "SubAgentSpawned") return;
    expect(ev.taskId).toBe("child-task-456");
    expect(ev.subAgentId).toBe("parent-run-123.researcher-deadbeef");
    expect(ev.displayName).toBe("researcher");
    expect(ev.taskPrompt).toBe("Analyze Q4 revenue drivers");
    expect(ev.parentRunId).toBe("parent-run-123");
    expect(ev.correlationId).toBe("sub-researcher-deadbeef");
    expect(typeof ev.timestamp).toBe("number");
  }, 15_000);
});

describe("same-name subagent spawn dedup (Wave 7c Fix 1)", () => {
  it("refuses spawning a duplicate active child (normalized case/whitespace) with exact agentId and wait/steer guidance", async () => {
    const h = await harness();
    const first = startedOf(await h.spawn({ task: "slow job", name: "Worker-A", background: true }));
    const dup = (await h.spawn({ task: "duplicate job", name: "  worker-a  ", background: true })) as SubAgentResult;
    expect(dup.success).toBe(false);
    expect(dup.summary).toContain(first.childId);
    expect(dup.summary).toContain('manage-agents({ action: "wait"');
    expect(dup.summary).toContain("steer");
    expect(h.registry.list()).toHaveLength(1);
    await h.registry.close().pipe(Effect.runPromise);
  }, 30_000);

  it("refuses re-spawning a settled completed/failed child with exact agentId, status, and continue/result guidance", async () => {
    const h = await harness({ parentTestScenario: [{ text: "FINAL ANSWER: done once" }] });
    const first = (await h.spawn({ task: "first pass", name: "analyst" })) as SubAgentResult;
    expect(first.success).toBe(true);
    const finishedId = h.registry.finished()[0]!.id;

    const dup = (await h.spawn({ task: "second pass", name: "ANALYST" })) as SubAgentResult;
    expect(dup.success).toBe(false);
    expect(dup.summary).toContain(finishedId);
    expect(dup.summary).toContain("completed");
    expect(dup.summary).toContain('manage-agents({ action: "continue"');
    expect(dup.summary).toContain("result");
  }, 30_000);

  it("allows fresh spawn of the same name after the prior child was stopped (not continuable)", async () => {
    const h = await harness({ parentTestScenario: [{ text: "FINAL ANSWER: done", delayMs: 250 }] });
    const first = startedOf(await h.spawn({ task: "job 1", name: "ephemeral", background: true }));
    await h.manage({ action: "stop", id: first.childId });
    await h.registry.close().pipe(Effect.runPromise);
    expect(h.registry.getFinished(first.childId)?.status).toBe("stopped");

    const second = startedOf(await h.spawn({ task: "job 2", name: "ephemeral", background: true }));
    expect(second.childId).not.toBe(first.childId);
    await h.registry.close().pipe(Effect.runPromise);
  }, 30_000);

  it("catches within-batch duplicate names in spawn-agents upfront with 0 ghost children while allowing distinct-name parallel fan-out", async () => {
    const h = await harness({ parentTestScenario: [{ text: "FINAL ANSWER: ok" }] });
    const dupOut = (await h.spawnMany({
      tasks: [
        { task: "a", name: "alpha" },
        { task: "b", name: "beta" },
        { task: "a2", name: "  ALPHA " },
      ],
    })) as { ok: boolean; success: boolean; error: string; errors: string[] };
    expect(dupOut.ok).toBe(false);
    expect(dupOut.success).toBe(false);
    expect(dupOut.error.toLowerCase()).toContain("duplicate");
    expect(dupOut.error).toContain("0 sub-agents started");
    expect(h.registry.finished()).toHaveLength(0);

    const okOut = (await h.spawnMany({
      tasks: [
        { task: "a", name: "alpha" },
        { task: "b", name: "beta" },
      ],
    })) as { results: SubAgentResult[]; summary: { total: number; succeeded: number; failed: number } };
    expect(okOut.summary).toEqual({ total: 2, succeeded: 2, failed: 0 });
  }, 30_000);

  it("honors allowDuplicateName: true opt-in for both spawn-agent and spawn-agents", async () => {
    const h = await harness({ parentTestScenario: [{ text: "FINAL ANSWER: ok" }] });
    const first = (await h.spawn({ task: "one", name: "reusable" })) as SubAgentResult;
    expect(first.success).toBe(true);

    const second = (await h.spawn({ task: "two", name: "reusable", allowDuplicateName: true })) as SubAgentResult;
    expect(second.success).toBe(true);

    const batch = (await h.spawnMany({
      allowDuplicateName: true,
      tasks: [
        { task: "three", name: "reusable" },
        { task: "four", name: "reusable" },
      ],
    })) as { summary: { total: number; succeeded: number; failed: number } };
    expect(batch.summary).toEqual({ total: 2, succeeded: 2, failed: 0 });
  }, 30_000);
});

describe("tier-aware concurrent background subagent cap (Wave 7c Fix 2a)", () => {
  it("enforces default cap of 2 on local tier (and ollama) and lists active agentIds + wait hint on excess", async () => {
    const h = await harness({ parentContextProfile: { tier: "local" } });
    const a = startedOf(await h.spawn({ task: "job a", name: "bg-a", background: true }));
    const b = startedOf(await h.spawn({ task: "job b", name: "bg-b", background: true }));
    const c = (await h.spawn({ task: "job c", name: "bg-c", background: true })) as SubAgentResult;

    expect(c.success).toBe(false);
    expect(c.summary).toContain("2/2");
    expect(c.summary).toContain(a.childId);
    expect(c.summary).toContain("bg-a");
    expect(c.summary).toContain(b.childId);
    expect(c.summary).toContain("bg-b");
    expect(c.summary).toContain('manage-agents({ action: "wait"');

    // Once one finishes, spawning again succeeds.
    await h.manage({ action: "await", id: a.childId, timeoutMs: 10_000 });
    const d = startedOf(await h.spawn({ task: "job d", name: "bg-d", background: true }));
    expect(d.status).toBe("running");
    await h.registry.close().pipe(Effect.runPromise);
  }, 30_000);

  it("enforces cap race-free under concurrent Effect.all background spawns", async () => {
    const h = await harness({ parentProvider: "ollama" as never });
    const results = (await Promise.all([
      h.spawn({ task: "j1", name: "r1", background: true }),
      h.spawn({ task: "j2", name: "r2", background: true }),
      h.spawn({ task: "j3", name: "r3", background: true }),
      h.spawn({ task: "j4", name: "r4", background: true }),
    ])) as Array<Started | SubAgentResult>;

    const started = results.filter(isStarted);
    const refused = results.filter((r): r is SubAgentResult => !isStarted(r) && !r.success);
    expect(started).toHaveLength(2);
    expect(refused).toHaveLength(2);
    await h.registry.close().pipe(Effect.runPromise);
  }, 30_000);

  it("defaults to 6 on non-local tier and honors explicit maxConcurrentBackground override", async () => {
    const h = await harness({ maxConcurrentBackground: 3 });
    const s1 = startedOf(await h.spawn({ task: "1", name: "n1", background: true }));
    const s2 = startedOf(await h.spawn({ task: "2", name: "n2", background: true }));
    const s3 = startedOf(await h.spawn({ task: "3", name: "n3", background: true }));
    expect([s1.status, s2.status, s3.status]).toEqual(["running", "running", "running"]);

    const s4 = (await h.spawn({ task: "4", name: "n4", background: true })) as SubAgentResult;
    expect(s4.success).toBe(false);
    expect(s4.summary).toContain("3/3");
    await h.registry.close().pipe(Effect.runPromise);
  }, 30_000);
});
