// Run: bun run repo test packages/runtime/tests/subagent/runtime-review-fixes.test.ts
//
// Five sub-agent runtime defects found in review (zero tokens, scripted `test` provider).
//
// Red-on-cut:
//  (1) local-agent-tools.ts: drop the `call.gatedUniverse` fallback in localAgentRuntimeOptions and the
//      options test fails; drop the `universe` branch of narrowAllowedByAccess and the pin in
//      seam-sub-agent-access-charter.test.ts fails.
//  (2) sub-agent-executor.ts: remove the `Effect.onInterrupt(settle, ...)` around the `await`:
//      "a background child stopped at run end" fails (meter stays 0).
//  (3) spawn-handlers.ts: index `rawTasks` as records again (the old cast): "a null element" fails
//      with a TypeError defect.
//  (4) sub-agent-memory-id.ts: build the suffix from `Date.now()` again: "same millisecond" fails.
//  (5) sub-agent-executor.ts / child-spend-probe.ts: stop passing `childBudget.release` to the fold:
//      "a sibling right after a fold" gets a refusal instead of the 0.7 share.
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Effect, Exit, Scope } from "effect";
import { childContext, rootContext, type AgentEvent } from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { makeRunBudgetMeter, withRunBudgetMeter } from "@reactive-agents/reasoning";
import { ReactiveAgents } from "../../src/builder.js";
import { childAgentsSlot, makeChildAgents } from "../../src/child-agents.js";
import { armRunBudget } from "../../src/engine/run-budget-arm.js";
import { startBackgroundSubAgent } from "../../src/builder/build-effect/background-spawn.js";
import { localAgentRuntimeOptions } from "../../src/builder/build-effect/local-agent-tools.js";
import { makeSpawnHandlers } from "../../src/builder/build-effect/spawn-handlers.js";
import { subAgentCorrelationId } from "../../src/builder/build-effect/sub-agent-memory-id.js";
import { foldChildMeter } from "../../src/builder/build-effect/child-spend-probe.js";
import { resolveChildBudget } from "../../src/builder/build-effect/sub-agent-strict-budget.js";
import type { SubAgentExecutorDeps } from "../../src/builder/build-effect/sub-agent-executor.js";

afterEach(() => {
  spyOn(Date, "now").mockRestore();
});

describe("(1) read-only access on an agent with no static tools list", () => {
  it("localAgentRuntimeOptions: the gated universe becomes allowedTools and is never a required tool", () => {
    const opts = localAgentRuntimeOptions(
      { name: "Scout", access: "read-only" },
      {},
      { childAgentId: "c", gatedUniverse: ["file-read", "final-answer"] },
    );
    expect(opts.allowedTools).toEqual(["file-read", "final-answer"]);
    expect(opts.requiredTools).toBeUndefined();
    expect(opts.enableTools).toBe(true);
  });

  it("without a gated universe (inherit, or a static list) allowedTools is unchanged", () => {
    expect(localAgentRuntimeOptions({ name: "S" }, {}, { childAgentId: "c" }).allowedTools).toBeUndefined();
    expect(localAgentRuntimeOptions({ name: "S", tools: ["file-write"] }, {}, { childAgentId: "c" }).allowedTools).toEqual(["file-write"]);
  });
});

describe("(2) a background child stopped at run end folds the spend it had made", () => {
  const makeDeps = async (): Promise<SubAgentExecutorDeps> => ({
    parentProvider: "test",
    parentModel: "test-model",
    defaultMaxIter: 4,
    getParentToolService: () => null,
    mcpServers: [],
    parentReasoningOptions: undefined,
    parentEnableGuardrails: undefined,
    parentEnableObservability: undefined,
    parentEnableCostTracking: undefined,
    parentObservabilityOptions: undefined,
    parentContextProfile: undefined,
    // One call completes at once (a tool call), the next outlives the run.
    parentTestScenario: [
      { toolCall: { name: "file-read", args: { path: "package.json" } } },
      { text: "FINAL ANSWER: late", delayMs: 5000 },
    ] as never,
    parentAgentId: "parent",
    getParentContext: () => undefined,
    toolsMod: await import("@reactive-agents/tools"),
  });

  it("closing the run's children after one finished call puts that call's spend on the parent meter", async () => {
    const deps = await makeDeps();
    const registry = makeChildAgents();
    const meter = makeRunBudgetMeter();
    const ctx = rootContext("parent-task", "parent");
    const run = <A>(effect: Effect.Effect<A>) =>
      Effect.runPromise(withRunBudgetMeter(effect, meter).pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry))));
    const out = await run(startBackgroundSubAgent({ task: "bg job", name: "bg" }, deps));
    expect(out).toMatchObject({ status: "running" });
    // Let the child's first call finish, then end the run (what startRun's ensuring does).
    await new Promise((r) => setTimeout(r, 600));
    expect(meter.tokens).toBe(0); // nothing folds while the child runs
    await Effect.runPromise(registry.close());
    expect(meter.tokens).toBeGreaterThan(0);
  }, 30_000);
});

describe("(2b) end to end: the run total includes a background child cut at run end", () => {
  // `settleRunSpend` (engine/run-budget-arm.ts) closes the run's children BEFORE settling the
  // meter, so the executor's interrupt fold lands on a live meter. Cut that `children.close()`
  // and this fails (350 of 529 tokens).
  it("result tokensUsed equals every billed call, the child's finished call included", async () => {
    const agent = await ReactiveAgents.create()
      .withName("bg-total")
      .withProvider("test")
      .withModel("test-model")
      .withTools({ allowedTools: ["file-read", "spawn-agent", "manage-agents"] })
      .withDynamicSubAgents({ maxIterations: 3 })
      .withTestScenario([
        { match: "CHILDWORK", toolCall: { name: "file-read", args: { path: "package.json" } } },
        { match: "CHILDWORK", text: "FINAL ANSWER: late", delayMs: 5000 },
        { match: "PARENTMARK", toolCall: { name: "spawn-agent", args: { task: "CHILDWORK read it", name: "kid", background: true } } },
        { text: "Done." },
      ] as never)
      .build();
    let billed = 0;
    await agent.subscribe((e: AgentEvent) => {
      if (e._tag === "LLMRequestCompleted") billed += e.tokensUsed;
    });
    const result = await agent.run("Delegate PARENTMARK work.");
    await agent.dispose();
    expect(billed).toBeGreaterThan(0);
    expect(result.metadata.tokensUsed).toBe(billed);
  }, 60_000);
});

describe("(3) spawn-agents with a malformed batch element", () => {
  it("null / string / array elements become failed results; valid ones still run; nothing throws", async () => {
    const seen: string[] = [];
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (a) => {
        seen.push(a.name);
        return Effect.succeed({ subAgentName: a.name, success: true, summary: "ok", tokensUsed: 0 });
      },
    });
    const out = (await Effect.runPromise(
      handlers.spawnAgentsHandler({ tasks: [null, { task: "do it", name: "good" }, "text", []] }),
    )) as { results: Array<{ success: boolean; summary: string }>; summary: { total: number; succeeded: number; failed: number } };
    expect(seen).toEqual(["good"]);
    expect(out.summary).toEqual({ total: 4, succeeded: 1, failed: 3 });
    expect(out.results[0]?.success).toBe(false);
    expect(out.results[0]?.summary).toContain("tasks[0]");
    expect(out.results[2]?.summary).toContain("tasks[2]");
  });

  it("an all-background batch with a malformed element refuses it and still starts the rest", async () => {
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (a) => Effect.succeed({ subAgentName: a.name, success: true, summary: "", tokensUsed: 0 }),
      startBackgroundSubAgent: (a) => Effect.succeed({ childId: `id-${a.name}`, name: a.name, status: "running", next: "" } as never),
    });
    const out = (await Effect.runPromise(
      handlers.spawnAgentsHandler({ background: true, tasks: [null, { task: "x", name: "good" }] }),
    )) as Array<Record<string, unknown>>;
    expect(out[0]?.success).toBe(false);
    expect(out[1]?.childId).toBe("id-good");
  });
});

describe("(4) same-name children get distinct agent ids", () => {
  it("the id suffix comes from the child's own run id, not the clock", () => {
    const parent = rootContext("t", "parent");
    const a = childContext(parent, "twin");
    const b = childContext(parent, "twin");
    expect(subAgentCorrelationId("twin", a.runId)).not.toBe(subAgentCorrelationId("twin", b.runId));
    expect(subAgentCorrelationId("twin", a.runId)).toMatch(/^sub-twin-[0-9a-f]{8}$/);
  });

  it("two spawn-agents children with one name in a frozen millisecond start under different ids", async () => {
    spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const started: string[] = [];
    const agent = await ReactiveAgents.create()
      .withName("twin-parent")
      .withProvider("test")
      .withModel("test-model")
      .withDynamicSubAgents({ maxIterations: 2 })
      .withTools()
      .withTestScenario([
        {
          match: "TWINS",
          toolCall: {
            name: "spawn-agents",
            args: {
              tasks: [
                { task: "job one", name: "twin", allowDuplicateName: true },
                { task: "job two", name: "twin", allowDuplicateName: true },
              ],
            },
          },
        },
        { text: "Done." },
      ])
      .build();
    await agent.subscribe((e: AgentEvent) => {
      if (e._tag === "AgentStarted" && e.parentAgentId !== undefined) started.push(e.agentId);
    });
    await agent.run("TWINS delegate both");
    await agent.dispose();
    expect(started.length).toBe(2);
    expect(new Set(started).size).toBe(2);
  }, 60_000);
});

describe("(5) a sibling right after a child folded its spend", () => {
  const LIMITS = { costLimit: 1, strict: true } as const;
  const inStrictRun = <A>(body: Effect.Effect<A, never, never>) =>
    Effect.runPromise(withRunScope(rootContext("t", "parent"))(armRunBudget(() => body, LIMITS)({ id: "t" })));

  it("is given the true remainder: the folded spend is not also counted as still reserved", async () => {
    const out = await inStrictRun(
      Effect.gen(function* () {
        const s1 = yield* Scope.make();
        const first = yield* resolveChildBudget(LIMITS).pipe(Scope.extend(s1));
        // The child folds 0.3 of its 1.0 reservation; its call scope has NOT closed yet.
        yield* foldChildMeter({ tokens: 10, cost: 0.3 }, first.release);
        const sibling = yield* Effect.scoped(resolveChildBudget(LIMITS));
        yield* Scope.close(s1, Exit.void);
        return { first, sibling };
      }),
    );
    expect(out.first.budgetLimits?.costLimit).toBe(1);
    expect(out.sibling.refusal).toBeUndefined();
    expect(out.sibling.budgetLimits?.costLimit).toBeCloseTo(0.7, 6);
  });

  it("releasing twice (fold, then scope close) returns the reservation once", async () => {
    const out = await inStrictRun(
      Effect.gen(function* () {
        const s1 = yield* Scope.make();
        const first = yield* resolveChildBudget(LIMITS).pipe(Scope.extend(s1));
        yield* foldChildMeter({ tokens: 1, cost: 0.2 }, first.release);
        yield* Scope.close(s1, Exit.void);
        return yield* Effect.scoped(resolveChildBudget(LIMITS));
      }),
    );
    expect(out.budgetLimits?.costLimit).toBeCloseTo(0.8, 6);
  });
});
