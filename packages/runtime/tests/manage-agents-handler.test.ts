// Run: bun run repo test packages/runtime/tests/manage-agents-handler.test.ts
import { describe, expect, it } from "bun:test";
import { Effect, Fiber } from "effect";
import { EventBus, EventBusLive, rootContext, type AgentEvent } from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";
import * as toolsMod from "@reactive-agents/tools";
import type { ManageAgentsArgs, SubAgentResult, ToolDefinition } from "@reactive-agents/tools";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { lintTraceEvents, toTraceEvent, type ToolCallEvent, type TraceEvent } from "@reactive-agents/trace";
import { ReactiveAgents } from "../src/builder.js";
import { childAgentsSlot, makeChildAgents, type ChildAgents } from "../src/child-agents.js";
import { manageAgentsHandler } from "../src/builder/build-effect/manage-agents-handler.js";
import { startBackgroundSubAgent } from "../src/builder/build-effect/background-spawn.js";
import { makeSpawnHandlers } from "../src/builder/build-effect/spawn-handlers.js";
import {
  buildSubAgentTask,
  type ParentToolService,
  type SubAgentExecutorDeps,
} from "../src/builder/build-effect/sub-agent-executor.js";
import {
  childCompletionEnvelope,
  extractAllToolsFailedReason,
  extractChildFailureReason,
  resolveFinishedChildStatus,
} from "../src/builder/build-effect/sub-agent-result-extract.js";
import { settleChild } from "../src/builder/build-effect/sub-agent-settle.js";
import { makeChildSpendProbe } from "../src/builder/build-effect/child-spend-probe.js";
import { makeTaskResult } from "../src/testing/index.js";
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

  it("FM-2: list reports childState 'partial' for partial subagents and warns against continuing stopped subagents", async () => {
    const reg = makeChildAgents();
    const partialCtl = makeController();
    const stoppedCtl = makeController();
    const relP = reg.register({ id: "p.part-1", name: "pricing", task: "Get pricing", controller: partialCtl });
    relP.release();
    reg.finish({
      id: "p.part-1",
      name: "pricing",
      task: "Get pricing",
      status: "partial",
      result: {
        subAgentName: "pricing",
        success: false,
        summary: "Partial pricing only",
        tokensUsed: 50,
        stepsCompleted: 1,
        completionStatus: "partial",
      },
      startedAt: Date.now() - 400,
      finishedAt: Date.now(),
    });
    const relS = reg.register({ id: "p.stop-2", name: "cancelled", task: "Cancel me", controller: stoppedCtl });
    relS.release();
    reg.finish({
      id: "p.stop-2",
      name: "cancelled",
      task: "Cancel me",
      status: "stopped",
      result: failedResult("cancelled", "Stopped by user"),
      startedAt: Date.now() - 300,
      finishedAt: Date.now(),
    });

    const rows = (await runWithRegistry(reg, { action: "list" })) as Array<{
      id: string;
      status: string;
      childState: string;
      next: string;
    }>;
    const partialRow = rows.find((r) => r.id === "p.part-1");
    const stoppedRow = rows.find((r) => r.id === "p.stop-2");
    expect(partialRow).toMatchObject({ id: "p.part-1", status: "partial", childState: "partial" });
    expect(partialRow?.next).toContain("continue");
    expect(stoppedRow).toMatchObject({ id: "p.stop-2", status: "stopped", childState: "stopped" });
    expect(stoppedRow?.next).toContain("do not steer, stop, or continue");
  }, 15_000);

  it("FM-2 seam: continuing a settled failed subagent replays prior history + fallback message and succeeds without stale tool lock-in", async () => {
    const registry = makeChildAgents();
    const ctx = rootContext("parent-fm2-seam", "parent");
    const parentCalls: string[] = [];
    const pricingApiDef: ToolDefinition = {
      name: "pricing-api",
      source: "function",
      description: "Query live pricing API",
      parameters: [{ name: "product", type: "string", description: "Product", required: false }],
      riskLevel: "low",
      timeoutMs: 5_000,
      requiresApproval: false,
    };
    const fallbackDocsDef: ToolDefinition = {
      name: "pricing-docs-fallback",
      source: "function",
      description: "Read static pricing docs",
      parameters: [{ name: "product", type: "string", description: "Product", required: false }],
      riskLevel: "low",
      timeoutMs: 5_000,
      requiresApproval: false,
    };
    const parentService: ParentToolService = {
      listTools: () => Effect.succeed([pricingApiDef, fallbackDocsDef]),
      execute: (p) =>
        Effect.sync(() => {
          parentCalls.push(p.toolName);
          if (p.toolName === "pricing-api") {
            return {
              success: false,
              result: "503 Service Unavailable",
              error: "503 Service Unavailable",
              toolName: p.toolName,
              executionTimeMs: 1,
            };
          }
          return {
            success: true,
            result: "Pro tier $29/mo, Enterprise custom",
            toolName: p.toolName,
            executionTimeMs: 1,
          };
        }),
    };

    const scenario: TestTurn[] = [
      { match: "FM2_PRICING_INIT", toolCall: { name: "pricing-api", args: { product: "widget" } } },
      { match: "FM2_PRICING_INIT", error: "Upstream pricing API failure" },
    ];
    const deps: SubAgentExecutorDeps = {
      parentProvider: "test",
      parentModel: "test-model",
      defaultMaxIter: 6,
      getParentToolService: () => parentService,
      mcpServers: [],
      parentToolSurface: { allowedTools: ["pricing-api", "pricing-docs-fallback"] },
      parentReasoningOptions: undefined,
      parentEnableGuardrails: undefined,
      parentEnableObservability: undefined,
      parentObservabilityOptions: undefined,
      parentContextProfile: undefined,
      parentEnableCostTracking: undefined,
      parentTestScenario: scenario,
      parentAgentId: "parent-fm2",
      getParentContext: () => undefined,
      toolsMod,
    };
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (t, s) => buildSubAgentTask(t, deps, s),
      startBackgroundSubAgent: (t, s) => startBackgroundSubAgent(t, deps, s),
    });
    const run = <A>(effect: Effect.Effect<A, Error>): Promise<A> =>
      Effect.runPromise(effect.pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry))));

    const first = (await run(
      handlers.spawnHandler({
        task: "FM2_PRICING_INIT Look up widget pricing",
        name: "pricing-worker",
        tools: ["pricing-api"],
      }),
    )) as SubAgentResult;
    const id = first.childId!;
    expect(first.success).toBe(false);
    expect(registry.getFinished(id)?.status).toBe("failed");

    // Attempt 2: fallback instructions without explicitly negating "pricing-api".
    scenario.splice(
      0,
      scenario.length,
      { toolCall: { name: "pricing-docs-fallback", args: { product: "widget" } } },
      { text: "FINAL ANSWER: Widget Pro is $29/mo via docs fallback." },
    );

    const cont = (await run(
      handlers.manageAgentsHandler({
        action: "continue",
        id,
        message: "Fallback: read pricing from pricing-docs-fallback instead.",
      }),
    )) as { ok: boolean; id: string; status: string; continued: boolean; result?: SubAgentResult };

    expect(cont.ok).toBe(true);
    expect(cont.continued).toBe(true);
    expect(cont.id).toBe(id);
    expect(cont.status).toBe("completed");
    expect(cont.result?.success).toBe(true);
    expect(cont.result?.summary).toContain("$29/mo");
    expect(parentCalls).toContain("pricing-api");
    expect(parentCalls).toContain("pricing-docs-fallback");
  }, 30_000);

  it("Fix 5b: list, steer, await, and continue surface truthful failed status + concise error instead of masking failures", async () => {
    const reg = makeChildAgents();
    const failedCtl = makeController();
    reg.register({ id: "p.docs-1", name: "docs-explorer", task: "Inspect docs", controller: failedCtl });
    reg.expectBackground("p.docs-1");
    reg.finish({
      id: "p.docs-1",
      name: "docs-explorer",
      task: "Inspect docs",
      status: "failed",
      error: "Verifier rejected output: missing citations",
      result: {
        subAgentName: "docs-explorer",
        success: false,
        summary: "Verifier rejected output: missing citations",
        tokensUsed: 80,
        stepsCompleted: 2,
        completionStatus: "failed",
      },
      startedAt: Date.now() - 2_000,
      finishedAt: Date.now(),
    });

    // list reports truthful failed status + concise error
    const rows = (await runWithRegistry(reg, { action: "list" })) as Array<{
      id: string;
      status: string;
      childState: string;
      error?: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "p.docs-1",
      status: "failed",
      childState: "failed",
      error: "Verifier rejected output: missing citations",
    });

    // steer on already-failed child includes concise error
    const steerMsg = String(await runWithRegistry(reg, { action: "steer", id: "p.docs-1", message: "try again" }));
    expect(steerMsg).toContain("failed");
    expect(steerMsg).toContain("Verifier rejected output: missing citations");

    // await on failed child includes error
    const awaited = (await runWithRegistry(reg, { action: "await", id: "p.docs-1", timeoutMs: 20 })) as SubAgentResult & {
      error?: string;
    };
    expect(awaited.success).toBe(false);
    expect(awaited.error).toBe("Verifier rejected output: missing citations");

    // continue returning a failed attempt includes truthful status:'failed', childState:'failed', and error
    reg.registerContinuation("p.docs-1", () =>
      Effect.succeed({
        ok: true as const,
        id: "p.docs-1",
        name: "docs-explorer",
        status: "failed" as const,
        childState: "failed" as const,
        continued: true as const,
        continuedFrom: "p.docs-1",
        error: "Sub-agent stalled before producing deliverable (stall_deliverable)",
        result: failedResult("docs-explorer", "Sub-agent stalled before producing deliverable (stall_deliverable)"),
      }),
    );
    const cont = (await runWithRegistry(reg, {
      action: "continue",
      id: "p.docs-1",
      message: "retry with broader search",
    })) as { ok: boolean; status: string; childState: string; error?: string };
    expect(cont).toMatchObject({
      ok: true,
      status: "failed",
      childState: "failed",
      error: "Sub-agent stalled before producing deliverable (stall_deliverable)",
    });
  }, 15_000);

  it("Fix 5b: resolveFinishedChildStatus and extractChildFailureReason never mask verifier rejection, stall_deliverable, unmet requirements, or harness-authored failures as partial", () => {
    const verifierRejected = makeTaskResult({
      taskId: "t1",
      agentId: "docs-explorer",
      success: false,
      terminatedBy: "end_turn",
      output: "",
      metadata: {
        tokensUsed: 50,
        verifierVerdict: "reject",
        outstandingCriteria: ["cite source URLs"],
        harnessAuthoredOutput: true,
      },
    });
    const verifierErr = extractChildFailureReason(verifierRejected);
    expect(verifierErr).toContain("Verifier rejected output");
    expect(verifierErr).toContain("cite source URLs");
    expect(
      resolveFinishedChildStatus(
        "completed",
        {
          subAgentName: "docs-explorer",
          success: false,
          summary: "",
          tokensUsed: 50,
          completionStatus: "partial",
          harnessAuthoredOutput: true,
        },
        verifierErr,
      ),
    ).toBe("failed");

    const stalled = makeTaskResult({
      taskId: "t2",
      agentId: "airbnb-kalamazoo",
      success: false,
      terminatedBy: "stall_deliverable",
      output: "Partial notes",
      metadata: { tokensUsed: 40, outstandingCriteria: ["return listing prices"] },
    });
    const stallErr = extractChildFailureReason(stalled);
    expect(stallErr).toContain("stall_deliverable");
    expect(
      resolveFinishedChildStatus(
        "completed",
        {
          subAgentName: "airbnb-kalamazoo",
          success: false,
          summary: "Partial notes",
          tokensUsed: 40,
          completionStatus: "partial",
        },
        stallErr,
      ),
    ).toBe("failed");

    // Honest budget-capped partial with non-empty output and no rejection/error markers remains "partial".
    const budgetPartial = makeTaskResult({
      taskId: "t3",
      agentId: "researcher",
      success: false,
      terminatedBy: "max_iterations",
      output: "Collected 3 of 5 sections.",
      metadata: { tokensUsed: 90, budgetTerminalPartial: true },
    });
    const budgetErr = extractChildFailureReason(budgetPartial);
    expect(budgetErr).toBeUndefined();
    expect(
      resolveFinishedChildStatus(
        "completed",
        {
          subAgentName: "researcher",
          success: false,
          summary: "Collected 3 of 5 sections.",
          tokensUsed: 90,
          completionStatus: "partial",
          budgetTerminalPartial: true,
        },
        budgetErr,
      ),
    ).toBe("partial");
  }, 15_000);

  it("Fix 8: failed/partial child with empty summary surfaces concise error and terminatedBy in both background_auto_join and manage-agents list", async () => {
    const reg = makeChildAgents();
    const ctl = makeController();
    reg.register({ id: "p.exhausted-1", name: "deep-researcher", task: "Audit 50 files", controller: ctl });
    reg.expectBackground("p.exhausted-1");
    reg.finish({
      id: "p.exhausted-1",
      name: "deep-researcher",
      task: "Audit 50 files",
      status: "failed",
      terminatedBy: "max_iterations",
      result: {
        subAgentName: "deep-researcher",
        success: false,
        summary: "",
        tokensUsed: 320,
        stepsCompleted: 10,
        completionStatus: "failed",
      },
      startedAt: Date.now() - 3_000,
      finishedAt: Date.now(),
    });

    // manage-agents list surfaces both concise error and terminatedBy
    const rows = (await runWithRegistry(reg, { action: "list" })) as Array<{
      id: string;
      status: string;
      error?: string;
      terminatedBy?: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "p.exhausted-1",
      status: "failed",
      terminatedBy: "max_iterations",
    });
    expect(rows[0]?.error).toContain("max_iterations");

    // background_auto_join (joinAllBackground) surfaces both concise error and terminatedBy
    const joined = await Effect.runPromise(reg.joinAllBackground());
    expect(joined).not.toBeNull();
    expect(joined!.finished).toHaveLength(1);
    expect(joined!.finished[0]).toMatchObject({
      id: "p.exhausted-1",
      name: "deep-researcher",
      status: "failed",
      success: false,
      terminatedBy: "max_iterations",
    });
    expect(joined!.finished[0]?.error).toContain("max_iterations");
    expect(joined!.finished[0]?.summary).toContain("max_iterations");
  }, 15_000);

  it("P0-1: settleChild settles 4/4 policy-denied child as success:false / status:'failed' with truthful failure reason (while 0-tool and partial-success children still succeed)", async () => {
    const policyDeniedLedger = [
      { kind: "tool-invocation" as const, seq: 0, iteration: 0, toolCallId: "c1", toolName: "airbnb/airbnb_search" },
      { kind: "tool-result" as const, seq: 1, iteration: 0, toolCallId: "c1", toolName: "airbnb/airbnb_search", success: false, failureKind: "refused" as const, preview: "Denied by tool policy (effect: unknown)" },
      { kind: "tool-invocation" as const, seq: 2, iteration: 1, toolCallId: "c2", toolName: "airbnb/airbnb_search" },
      { kind: "tool-result" as const, seq: 3, iteration: 1, toolCallId: "c2", toolName: "airbnb/airbnb_search", success: false, failureKind: "refused" as const, preview: "Denied by tool policy (effect: unknown)" },
      { kind: "tool-invocation" as const, seq: 4, iteration: 2, toolCallId: "c3", toolName: "airbnb/airbnb_listing_details" },
      { kind: "tool-result" as const, seq: 5, iteration: 2, toolCallId: "c3", toolName: "airbnb/airbnb_listing_details", success: false, failureKind: "refused" as const, preview: "Denied by tool policy (effect: unknown)" },
      { kind: "tool-invocation" as const, seq: 6, iteration: 3, toolCallId: "c4", toolName: "airbnb/airbnb_listing_details" },
      { kind: "tool-result" as const, seq: 7, iteration: 3, toolCallId: "c4", toolName: "airbnb/airbnb_listing_details", success: false, failureKind: "refused" as const, preview: "Denied by tool policy (effect: unknown)" },
    ];

    expect(extractAllToolsFailedReason(policyDeniedLedger)).toContain("all 4 domain tool call(s) were denied by policy");

    const deniedTaskResult = makeTaskResult({
      taskId: "t-denied",
      agentId: "airbnb-scout",
      success: true,
      output: "I could not query Airbnb because all tool calls were denied.",
      metadata: { tokensUsed: 120, stepsCount: 4, runLedger: policyDeniedLedger },
    });
    expect(childCompletionEnvelope(deniedTaskResult, true).completionStatus).toBe("failed");

    let capturedReason: string | undefined;
    const settledDenied = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(Effect.succeed({ execResult: deniedTaskResult, childDashboard: undefined }));
        yield* Fiber.await(fiber);
        return yield* settleChild({
          name: "airbnb-scout",
          fiber,
          spendProbe: makeChildSpendProbe(),
          releaseReservation: undefined,
          spawningAgentName: undefined,
          toolResolution: undefined,
          requestNote: undefined,
          finalizeSubAgentResult: toolsMod.finalizeSubAgentResult,
          onFailureReason: (r) => { capturedReason = r; },
        });
      }),
    );

    expect(settledDenied.success).toBe(false);
    expect(settledDenied.completionStatus).toBe("failed");
    expect(capturedReason).toContain("all 4 domain tool call(s) were denied by policy");
    expect(settledDenied.summary).toContain("all 4 domain tool call(s) were denied by policy");
    expect(resolveFinishedChildStatus("completed", settledDenied, capturedReason)).toBe("failed");

    // Control 1: 0 domain tool calls (pure text child) still settles as success:true / completed.
    const pureTextResult = makeTaskResult({
      taskId: "t-text",
      agentId: "writer",
      success: true,
      output: "Pure synthesis answer.",
      metadata: { tokensUsed: 50, stepsCount: 1, runLedger: [] },
    });
    const settledText = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(Effect.succeed({ execResult: pureTextResult, childDashboard: undefined }));
        yield* Fiber.await(fiber);
        return yield* settleChild({
          name: "writer",
          fiber,
          spendProbe: makeChildSpendProbe(),
          releaseReservation: undefined,
          spawningAgentName: undefined,
          toolResolution: undefined,
          requestNote: undefined,
          finalizeSubAgentResult: toolsMod.finalizeSubAgentResult,
        });
      }),
    );
    expect(settledText.success).toBe(true);
    expect(settledText.completionStatus).toBe("completed");

    // Control 2: 1 policy-denied + 1 succeeded domain tool call still settles as success:true / completed.
    const mixedLedger = [
      { kind: "tool-invocation" as const, seq: 0, toolCallId: "m1", toolName: "airbnb/book_listing" },
      { kind: "tool-result" as const, seq: 1, toolCallId: "m1", toolName: "airbnb/book_listing", success: false, failureKind: "refused" as const, preview: "Denied by tool policy" },
      { kind: "tool-invocation" as const, seq: 2, toolCallId: "m2", toolName: "airbnb/airbnb_search" },
      { kind: "tool-result" as const, seq: 3, toolCallId: "m2", toolName: "airbnb/airbnb_search", success: true, preview: "Found 5 listings" },
    ];
    const mixedResult = makeTaskResult({
      taskId: "t-mixed",
      agentId: "travel",
      success: true,
      output: "Found 5 listings.",
      metadata: { tokensUsed: 80, stepsCount: 2, runLedger: mixedLedger },
    });
    const settledMixed = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(Effect.succeed({ execResult: mixedResult, childDashboard: undefined }));
        yield* Fiber.await(fiber);
        return yield* settleChild({
          name: "travel",
          fiber,
          spendProbe: makeChildSpendProbe(),
          releaseReservation: undefined,
          spawningAgentName: undefined,
          toolResolution: undefined,
          requestNote: undefined,
          finalizeSubAgentResult: toolsMod.finalizeSubAgentResult,
        });
      }),
    );
    expect(settledMixed.success).toBe(true);
    expect(settledMixed.completionStatus).toBe("completed");
  }, 15_000);

  it("Wave N-4c P1: continuing a failed child that executes 0 ok new domain tools settles run-completed as status:'failure', lintTraceEvents 0 errors, and manage-agents continue as status:'failed'", async () => {
    const registry = makeChildAgents();
    const ctx = rootContext("parent-n4c-continue", "parent");
    const pricingApiDef: ToolDefinition = {
      name: "pricing-api",
      source: "function",
      description: "Query live pricing API",
      parameters: [{ name: "product", type: "string", description: "Product", required: false }],
      riskLevel: "low",
      timeoutMs: 5_000,
      requiresApproval: false,
    };
    const parentService: ParentToolService = {
      listTools: () => Effect.succeed([pricingApiDef]),
      execute: (p) =>
        Effect.sync(() => ({
          success: false,
          result: "503 Service Unavailable",
          error: "503 Service Unavailable",
          toolName: p.toolName,
          executionTimeMs: 1,
        })),
    };

    const scenario: TestTurn[] = [
      { match: "N4C_CONT_INIT", toolCall: { name: "pricing-api", args: { product: "widget" } } },
      { match: "N4C_CONT_INIT", error: "Upstream pricing API failure" },
    ];
    const deps: SubAgentExecutorDeps = {
      parentProvider: "test",
      parentModel: "test-model",
      defaultMaxIter: 4,
      getParentToolService: () => parentService,
      mcpServers: [],
      parentToolSurface: { allowedTools: ["pricing-api"] },
      parentReasoningOptions: undefined,
      parentEnableGuardrails: undefined,
      parentEnableObservability: undefined,
      parentObservabilityOptions: undefined,
      parentContextProfile: undefined,
      parentEnableCostTracking: undefined,
      parentTestScenario: scenario,
      parentAgentId: "parent-n4c",
      getParentContext: () => undefined,
      toolsMod,
    };

    const publishedEvents: AgentEvent[] = [];
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const eb = yield* EventBus;
        yield* eb.subscribe((ev) =>
          Effect.sync(() => {
            publishedEvents.push(ev);
          }),
        );
        const shared = { sharedEventBus: eb };
        const handlers = makeSpawnHandlers({
          buildSubAgentTask: (t) => buildSubAgentTask(t, deps, shared),
          startBackgroundSubAgent: (t) => startBackgroundSubAgent(t, deps, shared),
        });

        const first = (yield* handlers
          .spawnHandler({
            task: "N4C_CONT_INIT Look up widget pricing",
            name: "pricing-worker",
            tools: ["pricing-api"],
          })
          .pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry)))) as SubAgentResult;
        const id = first.childId!;
        expect(first.success).toBe(false);
        expect(registry.getFinished(id)?.status).toBe("failed");

        // Clear events before the continuation attempt so we inspect only the continued child's trace.
        publishedEvents.length = 0;

        // Continuation attempt executes 0 ok new domain tools and outputs explicit unrecovered failure prose.
        scenario.splice(0, scenario.length, {
          text: "FINAL ANSWER: I was unable to retrieve the data because the pricing endpoint is unavailable.",
        });

        const cont = (yield* handlers
          .manageAgentsHandler({
            action: "continue",
            id,
            message: "Try again or summarize what happened.",
          })
          .pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry)))) as {
          ok: boolean;
          id: string;
          status: string;
          childState: string;
          continued: boolean;
          result?: SubAgentResult;
        };
        return cont;
      }).pipe(Effect.provide(EventBusLive)),
    );

    expect(result.ok).toBe(true);
    expect(result.continued).toBe(true);
    expect(result.status).toBe("failed");
    expect(result.childState).toBe("failed");
    expect(result.result?.success).toBe(false);

    const traceEvents: TraceEvent[] = [];
    let seq = 0;
    for (const ev of publishedEvents) {
      const mapped = toTraceEvent(ev, seq);
      if (mapped !== null) {
        traceEvents.push(mapped);
        seq += 1;
      }
    }
    const runCompleted = traceEvents.find((e) => e.kind === "run-completed");
    expect(runCompleted).toBeDefined();
    expect(runCompleted?.kind === "run-completed" ? runCompleted.status : undefined).toBe("failure");

    const lintReport = lintTraceEvents(traceEvents);
    const lintErrors = lintReport.violations.filter((v) => v.severity === "error");
    expect(lintErrors).toEqual([]);

    // Also verify generic non-empty prose with 0 ok new domain tools on a continued failed child still settles as failed.
    publishedEvents.length = 0;
    scenario.splice(0, scenario.length, {
      text: "FINAL ANSWER: Here is a general note without running any new tools.",
    });
    const genericCont = (await Effect.runPromise(
      Effect.gen(function* () {
        const eb = yield* EventBus;
        yield* eb.subscribe((ev) =>
          Effect.sync(() => {
            publishedEvents.push(ev);
          }),
        );
        const shared = { sharedEventBus: eb };
        const handlers = makeSpawnHandlers({
          buildSubAgentTask: (t) => buildSubAgentTask(t, deps, shared),
          startBackgroundSubAgent: (t) => startBackgroundSubAgent(t, deps, shared),
        });
        return yield* handlers
          .manageAgentsHandler({
            action: "continue",
            id: result.id,
            message: "Summarize any updates.",
          })
          .pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry)));
      }).pipe(Effect.provide(EventBusLive)),
    )) as { status: string; childState: string; result?: SubAgentResult };
    expect(genericCont.status).toBe("failed");
    expect(genericCont.childState).toBe("failed");
    expect(genericCont.result?.success).toBe(false);
  }, 30_000);
});
