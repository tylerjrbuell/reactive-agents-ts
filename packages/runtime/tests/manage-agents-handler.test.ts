// Run: bun run repo test packages/runtime/tests/manage-agents-handler.test.ts
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { rootContext, type AgentEvent } from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";
import type { ManageAgentsArgs, SubAgentResult } from "@reactive-agents/tools";
import { toTraceEvent, type ToolCallEvent } from "@reactive-agents/trace";
import { ReactiveAgents } from "../src/builder.js";
import { childAgentsSlot, makeChildAgents, type ChildAgents } from "../src/child-agents.js";
import { manageAgentsHandler } from "../src/builder/build-effect/manage-agents-handler.js";
import { RunController } from "../src/run-controller.js";

function makeController(ended = false): RunController {
  const controller = new RunController(new AbortController());
  if (ended) controller.markCompleted();
  return controller;
}

function runWithRegistry(reg: ChildAgents, args: ManageAgentsArgs): Promise<unknown> {
  const ctx = rootContext("parent-1", "parent");
  return Effect.runPromise(
    manageAgentsHandler(args).pipe(withRunScope(ctx, bindRun(childAgentsSlot, reg))),
  );
}

const okResult = (name: string, summary: string): SubAgentResult => ({
  subAgentName: name,
  success: true,
  summary,
  tokensUsed: 100,
  stepsCompleted: 2,
});

const failedResult = (name: string, summary: string): SubAgentResult => ({
  subAgentName: name,
  success: false,
  summary,
  tokensUsed: 40,
  stepsCompleted: 1,
});

describe("manageAgentsHandler — hardened multi-agent orchestration", () => {
  it("list includes actionable next guidance per child and deduplicates a child in both live and finished stores", async () => {
    const reg = makeChildAgents();
    const btc = makeController();
    const eth = makeController();
    reg.register({ id: "p.btc-1111", name: "btc", task: "Research BTC", controller: btc });
    reg.expectBackground("p.btc-1111");
    reg.register({ id: "p.eth-2222", name: "eth", task: "Research ETH", controller: eth });
    reg.expectBackground("p.eth-2222");

    // Simulate race where finish() landed before release() removed eth from live map.
    reg.finish({
      id: "p.eth-2222",
      name: "eth",
      task: "Research ETH",
      status: "completed",
      result: okResult("eth", "ETH findings"),
      startedAt: Date.now() - 2000,
      finishedAt: Date.now(),
    });

    const rows = (await runWithRegistry(reg, { action: "list" })) as Array<{
      id: string;
      name: string;
      status: string;
      done: boolean;
      elapsedMs: number;
      next: string;
    }>;

    // Must not duplicate p.eth-2222; finished entry wins.
    expect(rows).toHaveLength(2);
    const btcRow = rows.find((r) => r.id === "p.btc-1111");
    const ethRow = rows.find((r) => r.id === "p.eth-2222");
    expect(btcRow).toMatchObject({ id: "p.btc-1111", status: "running", done: false });
    expect(btcRow?.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(btcRow?.next).toContain("report back automatically");
    expect(ethRow).toMatchObject({ id: "p.eth-2222", status: "completed", done: true });
    expect(ethRow?.next).toContain("reported back automatically");
    expect(ethRow?.next).toContain("do not steer or stop");
  }, 15_000);

  it("await with no id collects already-finished background children alongside newly finished and running ones", async () => {
    const reg = makeChildAgents();
    const fast = makeController();
    const slow = makeController();
    const relFast = reg.register({ id: "p.fast-1", name: "fast", task: "fast", controller: fast });
    reg.expectBackground("p.fast-1");
    reg.register({ id: "p.slow-2", name: "slow", task: "slow", controller: slow });
    reg.expectBackground("p.slow-2");

    // `fast` finishes BEFORE the parent calls manage-agents await!
    relFast.release();
    reg.finish({
      id: "p.fast-1",
      name: "fast",
      task: "fast",
      status: "completed",
      result: okResult("fast", "fast done"),
      startedAt: Date.now() - 500,
      finishedAt: Date.now(),
    });

    const partial = (await runWithRegistry(reg, { action: "await", timeoutMs: 25 })) as {
      results: SubAgentResult[];
      summary: { total: number; succeeded: number; failed: number };
      running?: Array<{ id: string; name: string; status: string }>;
      timedOutAfterMs?: number;
      next?: string;
    };

    expect(partial.results.map((r) => r.subAgentName)).toEqual(["fast"]);
    expect(partial.summary).toEqual({ total: 1, succeeded: 1, failed: 0 });
    expect(partial.running).toEqual([{ id: "p.slow-2", name: "slow", status: "running" }]);
    expect(partial.timedOutAfterMs).toBe(25);
    expect(partial.next).toContain("p.slow-2");
    expect(partial.next).toContain("auto-joined");

    // Now `slow` also finishes with failure; bare await must still return BOTH settled children (not "no background sub-agents").
    reg.finish({
      id: "p.slow-2",
      name: "slow",
      task: "slow",
      status: "failed",
      result: failedResult("slow", "upstream error"),
      startedAt: Date.now() - 1000,
      finishedAt: Date.now(),
    });

    const settled = (await runWithRegistry(reg, { action: "await", timeoutMs: 25 })) as {
      results: SubAgentResult[];
      summary: { total: number; succeeded: number; failed: number };
      running?: unknown;
    };
    expect(settled.results.map((r) => r.subAgentName)).toEqual(["fast", "slow"]);
    expect(settled.summary).toEqual({ total: 2, succeeded: 1, failed: 1 });
    expect(settled.running).toBeUndefined();
  }, 15_000);

  it("await timeout by id reports timedOutAfterMs, elapsedMs, and actionable next while keeping running shape", async () => {
    const reg = makeChildAgents();
    const slow = makeController();
    reg.register({ id: "p.slow-1", name: "slow", task: "slow", controller: slow });
    reg.expectBackground("p.slow-1");

    const timedOut = (await runWithRegistry(reg, { action: "await", id: "p.slow-1", timeoutMs: 20 })) as {
      status: string;
      running: Array<{ id: string; name: string; status: string }>;
      timedOutAfterMs: number;
      elapsedMs: number;
      next: string;
    };
    expect(timedOut.status).toBe("running");
    expect(timedOut.running).toEqual([{ id: "p.slow-1", name: "slow", status: "running" }]);
    expect(timedOut.timedOutAfterMs).toBe(20);
    expect(timedOut.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(timedOut.next).toContain("p.slow-1");
    expect(timedOut.next).toContain("auto-joined");
  }, 15_000);

  it("surfaces finished sub-agent ids on unknown/missing ids and gives await guidance when steer hits an ended child", async () => {
    const reg = makeChildAgents();
    const done = makeController();
    const rel = reg.register({ id: "p.done-1", name: "done", task: "done", controller: done });
    reg.expectBackground("p.done-1");
    rel.release();
    reg.finish({
      id: "p.done-1",
      name: "done",
      task: "done",
      status: "failed",
      result: failedResult("done", "boom"),
      startedAt: Date.now() - 500,
      finishedAt: Date.now(),
    });

    // Awaiting an already-failed child returns its failed result cleanly.
    const awaitedFailed = (await runWithRegistry(reg, { action: "await", id: "p.done-1", timeoutMs: 10 })) as SubAgentResult;
    expect(awaitedFailed).toMatchObject({ subAgentName: "done", success: false, summary: "boom" });

    // Unknown await id names finished sub-agents so parent can recover.
    const unknownAwait = String(await runWithRegistry(reg, { action: "await", id: "p.typo-9", timeoutMs: 10 }));
    expect(unknownAwait).toContain("No such background sub-agent of this run: p.typo-9");
    expect(unknownAwait).toContain("p.done-1");

    // Missing steer id names finished sub-agents and tells parent to await instead.
    const missingSteer = String(await runWithRegistry(reg, { action: "steer", message: "hello" }));
    expect(missingSteer).toContain("manage-agents steer needs an id");
    expect(missingSteer).toContain("p.done-1");

    // Race: child still in live map but controller already ended (no-live-run).
    const endedLive = makeController(true);
    reg.register({ id: "p.ended-2", name: "ended", task: "ended", controller: endedLive });
    const steerEnded = String(await runWithRegistry(reg, { action: "steer", id: "p.ended-2", message: "hello" }));
    expect(steerEnded).toContain("already ended");
    expect(steerEnded).toContain("reported back automatically");
  }, 15_000);

  it("includes structured childState and activeCount on list and await results", async () => {
    const reg = makeChildAgents();
    const a = makeController();
    const b = makeController();
    reg.register({ id: "p.a-1", name: "alpha", task: "alpha", controller: a });
    reg.expectBackground("p.a-1");
    const relB = reg.register({ id: "p.b-2", name: "beta", task: "beta", controller: b });
    reg.expectBackground("p.b-2");
    relB.release();
    reg.finish({
      id: "p.b-2",
      name: "beta",
      task: "beta",
      status: "completed",
      result: okResult("beta", "beta done"),
      startedAt: Date.now() - 500,
      finishedAt: Date.now(),
    });

    const rows = (await runWithRegistry(reg, { action: "list" })) as Array<{
      id: string;
      status: string;
      childState: string;
      activeCount: number;
    }>;
    const alphaRow = rows.find((r) => r.id === "p.a-1");
    const betaRow = rows.find((r) => r.id === "p.b-2");
    expect(alphaRow?.childState).toBe("running");
    expect(alphaRow?.activeCount).toBe(1);
    expect(betaRow?.childState).toBe("completed");
    expect(betaRow?.activeCount).toBe(1);

    const timedOut = (await runWithRegistry(reg, { action: "await", id: "p.a-1", timeoutMs: 20 })) as {
      childState: string;
      activeCount: number;
    };
    expect(timedOut.childState).toBe("running");
    expect(timedOut.activeCount).toBe(1);

    const partialBatch = (await runWithRegistry(reg, { action: "await", timeoutMs: 20 })) as {
      childState: string;
      activeCount: number;
    };
    expect(partialBatch.childState).toBe("running");
    expect(partialBatch.activeCount).toBe(1);

    reg.finish({
      id: "p.a-1",
      name: "alpha",
      task: "alpha",
      status: "completed",
      result: okResult("alpha", "alpha done"),
      startedAt: Date.now() - 600,
      finishedAt: Date.now(),
    });
    const settledBatch = (await runWithRegistry(reg, { action: "await", timeoutMs: 20 })) as {
      childState: string;
      activeCount: number;
    };
    expect(settledBatch.childState).toBe("completed");
    expect(settledBatch.activeCount).toBe(0);
  }, 15_000);

  it("P-3: manage-agents continue on a never-spawned agent preserves { ok: false, reason: 'not-found' } and normalizes tool-call-end with ok: false", async () => {
    const reg = makeChildAgents();
    const rawResult = (await runWithRegistry(reg, {
      action: "continue",
      id: "never-spawned",
      message: "please follow up",
    })) as { ok: false; reason: string; message: string };

    expect(rawResult.ok).toBe(false);
    expect(rawResult.reason).toBe("not-found");
    expect(rawResult.message).toContain("never-spawned");

    // Structured object ToolCallCompleted -> trace normalize
    const objectEvent: Extract<AgentEvent, { _tag: "ToolCallCompleted" }> = {
      _tag: "ToolCallCompleted",
      taskId: "task-p3",
      toolName: "manage-agents",
      callId: "call-p3-1",
      durationMs: 2,
      success: true,
      result: rawResult,
      iteration: 1,
    };
    const normalized = toTraceEvent(objectEvent, 1) as ToolCallEvent;
    expect(normalized.kind).toBe("tool-call-end");
    expect(normalized.ok).toBe(false);
    expect(normalized.error).toBe("not-found");
    expect(normalized.result).toEqual(rawResult);
  }, 15_000);

  it("P-3 seam: real agent calling manage-agents continue on never-spawned agent emits tool-call-end ok: false without breaking caller JSON result parsing", async () => {
    const toolCompletedEvents: Array<Extract<AgentEvent, { _tag: "ToolCallCompleted" }>> = [];
    const agent = await ReactiveAgents.create()
      .withName("p3-seam-parent")
      .withProvider("test")
      .withModel("test-model")
      .withTools()
      .withDynamicSubAgents()
      .withReasoning({ defaultStrategy: "reactive" })
      .withTestScenario([
        {
          match: "P3_NEVER_SPAWNED",
          toolCall: {
            name: "manage-agents",
            args: { action: "continue", id: "never-spawned", message: "follow up" },
          },
        },
        { text: "FINAL ANSWER: handled not-found" },
      ] as never)
      .build();

    try {
      const unsub = await agent.subscribe("ToolCallCompleted", (ev) => {
        toolCompletedEvents.push(ev);
      });
      try {
        const result = await agent.run("P3_NEVER_SPAWNED continue a missing worker");
        expect(result.success).toBe(true);
      } finally {
        unsub();
      }
    } finally {
      await agent.dispose();
    }

    const manageCall = toolCompletedEvents.find((e) => e.toolName === "manage-agents");
    expect(manageCall).toBeDefined();
    // Caller payload remains parseable JSON / structured object with { ok: false, reason: "not-found" }
    const parsedPayload =
      typeof manageCall!.result === "string"
        ? (JSON.parse(manageCall!.result) as Record<string, unknown>)
        : (manageCall!.result as Record<string, unknown>);
    expect(parsedPayload).toMatchObject({ ok: false, reason: "not-found" });

    const normalized = toTraceEvent(manageCall!, 1) as ToolCallEvent;
    expect(normalized.kind).toBe("tool-call-end");
    expect(normalized.ok).toBe(false);
    expect(normalized.error).toBe("not-found");
  }, 30_000);
});
