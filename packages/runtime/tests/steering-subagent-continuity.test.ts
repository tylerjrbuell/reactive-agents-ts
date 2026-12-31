// Run: bun run repo test packages/runtime/tests/steering-subagent-continuity.test.ts
import { describe, expect, it } from "bun:test";
import { Effect, Exit, Fiber } from "effect";
import { rootContext } from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";
import type { SubAgentResult } from "@reactive-agents/tools";
import { childAgentsSlot, makeChildAgents, type ChildAgents } from "../src/child-agents.js";
import { makeChildController } from "../src/builder/build-effect/child-run.js";
import { manageAgentsHandler } from "../src/builder/build-effect/manage-agents-handler.js";
import { RunController } from "../src/run-controller.js";

function runWithRegistry(reg: ChildAgents, args: Parameters<typeof manageAgentsHandler>[0]): Promise<unknown> {
  return Effect.runPromise(
    manageAgentsHandler(args).pipe(
      withRunScope(rootContext("parent-cont", "parent"), bindRun(childAgentsSlot, reg)),
    ),
  );
}

const okResult = (name: string, summary: string): SubAgentResult => ({
  subAgentName: name,
  success: true,
  summary,
  tokensUsed: 100,
  stepsCompleted: 2,
});

describe("Item 221 Slice A — subagent continuity & live steering wakeup", () => {
  it("retains history snapshots for both foreground and background finished children and continues them via manage-agents", async () => {
    const reg = makeChildAgents();
    const seenPrompts: string[] = [];
    const seenContinuedFrom: string[] = [];
    const seenBackground: boolean[] = [];

    // Foreground child (never called expectBackground!)
    const fgCtl = new RunController(new AbortController());
    const fgReg = reg.register({
      id: "parent.btc-1111",
      name: "crypto-worker-btc",
      task: "Find BTC price",
      controller: fgCtl,
    });
    reg.registerContinuation("parent.btc-1111", ({ child, snapshot, message, background, continuedFrom }) =>
      Effect.sync(() => {
        seenPrompts.push(message);
        seenContinuedFrom.push(continuedFrom);
        seenBackground.push(background);
        expect(snapshot.messages?.length).toBeGreaterThan(0);
        return {
          ok: true as const,
          id: background ? `${child.id}-bg2` : `${child.id}-fg2`,
          name: child.name,
          status: background ? ("running" as const) : ("completed" as const),
          childState: background ? ("running" as const) : ("completed" as const),
          continued: true as const,
          continuedFrom,
          result: okResult(child.name, `continued with: ${message}`),
        };
      }),
    );
    fgReg.release();
    reg.finish({
      id: "parent.btc-1111",
      name: "crypto-worker-btc",
      task: "Find BTC price",
      status: "completed",
      result: okResult("crypto-worker-btc", "BTC is $95k"),
      startedAt: Date.now() - 1000,
      finishedAt: Date.now(),
      snapshot: {
        messages: [
          { role: "user", content: "Find BTC price" },
          { role: "assistant", content: "BTC is $95k" },
        ],
        systemPrompt: "You are a crypto researcher.",
        toolNames: ["web-search"],
        model: "test-model",
        provider: "test",
      },
    });

    // Foreground child MUST be retained in finished() and retrievable by id OR unique name.
    expect(reg.getFinished("parent.btc-1111")?.snapshot?.messages).toHaveLength(2);
    expect(reg.getFinished("crypto-worker-btc")?.id).toBe("parent.btc-1111");

    // Continue blocking by id.
    const fgCont = (await runWithRegistry(reg, {
      action: "continue",
      id: "parent.btc-1111",
      message: "Now add ETF net inflows",
    })) as { ok: boolean; continued: boolean; continuedFrom: string; status: string; id: string };
    expect(fgCont).toMatchObject({
      ok: true,
      continued: true,
      continuedFrom: "parent.btc-1111",
      status: "completed",
      id: "parent.btc-1111-fg2",
    });

    // Continue in background by unique name.
    const bgCont = (await runWithRegistry(reg, {
      action: "continue",
      id: "crypto-worker-btc",
      message: "Track macro risks in background",
      background: true,
    })) as { ok: boolean; continued: boolean; continuedFrom: string; status: string; id: string };
    expect(bgCont).toMatchObject({
      ok: true,
      continued: true,
      continuedFrom: "parent.btc-1111",
      status: "running",
      id: "parent.btc-1111-bg2",
    });

    expect(seenPrompts).toEqual(["Now add ETF net inflows", "Track macro risks in background"]);
    expect(seenContinuedFrom).toEqual(["parent.btc-1111", "parent.btc-1111"]);
    expect(seenBackground).toEqual([false, true]);
  });

  it("refuses continue on a still-running child and returns explicit wait and steer repair hints", async () => {
    const reg = makeChildAgents();
    const ctl = new RunController(new AbortController());
    reg.register({ id: "parent.live-1", name: "live-worker", task: "Work", controller: ctl });

    const byId = (await runWithRegistry(reg, {
      action: "continue",
      id: "parent.live-1",
      message: "focus on fees",
    })) as { ok: boolean; reason: string; message: string };
    expect(byId.ok).toBe(false);
    expect(byId.reason).toBe("still-running");
    expect(byId.message).toContain('manage-agents({ action: "wait", id: "parent.live-1" })');
    expect(byId.message).toContain('manage-agents({ action: "steer", id: "parent.live-1", message })');

    const byName = (await runWithRegistry(reg, {
      action: "continue",
      id: "live-worker",
      message: "focus on fees",
    })) as { ok: boolean; reason: string; message: string };
    expect(byName.ok).toBe(false);
    expect(byName.reason).toBe("still-running");
    expect(byName.message).toContain('manage-agents({ action: "wait", id: "parent.live-1" })');
    expect(byName.message).toContain("steer");
  });

  it("FM-2: continues settled failed and partial subagents with retained prior history and fallback message", async () => {
    const reg = makeChildAgents();
    const seen: Array<{ id: string; status: string; priorCount: number; message: string }> = [];

    // 1. Settled failed child
    const failCtl = new RunController(new AbortController());
    const failReg = reg.register({
      id: "parent.pricing-fail",
      name: "pricing-worker",
      task: "Fetch pricing table",
      controller: failCtl,
    });
    reg.registerContinuation("parent.pricing-fail", ({ child, snapshot, message, continuedFrom }) =>
      Effect.sync(() => {
        seen.push({
          id: child.id,
          status: child.status,
          priorCount: snapshot.messages?.length ?? 0,
          message,
        });
        return {
          ok: true as const,
          id: continuedFrom,
          name: child.name,
          status: "completed" as const,
          childState: "completed" as const,
          continued: true as const,
          continuedFrom,
          result: okResult(child.name, `recovered: ${message}`),
        };
      }),
    );
    failReg.release();
    reg.finish({
      id: "parent.pricing-fail",
      name: "pricing-worker",
      task: "Fetch pricing table",
      status: "failed",
      result: {
        subAgentName: "pricing-worker",
        success: false,
        summary: "Pricing API returned 503",
        tokensUsed: 45,
        stepsCompleted: 1,
        completionStatus: "failed",
      },
      startedAt: Date.now() - 1000,
      finishedAt: Date.now(),
      snapshot: {
        messages: [
          { role: "user", content: "Fetch pricing table" },
          { role: "assistant", content: "Pricing API returned 503" },
        ],
        resultSummary: "Pricing API returned 503",
      },
    });

    const failedCont = (await runWithRegistry(reg, {
      action: "continue",
      id: "parent.pricing-fail",
      message: "Fallback: estimate pricing from public docs",
    })) as { ok: boolean; continued: boolean; status: string; result?: SubAgentResult };
    expect(failedCont.ok).toBe(true);
    expect(failedCont.continued).toBe(true);
    expect(failedCont.status).toBe("completed");
    expect(failedCont.result?.summary).toContain("Fallback: estimate pricing from public docs");

    // 2. Settled partial child
    const partialCtl = new RunController(new AbortController());
    const partialReg = reg.register({
      id: "parent.pricing-partial",
      name: "pricing-partial-worker",
      task: "Collect enterprise pricing",
      controller: partialCtl,
    });
    reg.registerContinuation("parent.pricing-partial", ({ child, snapshot, message, continuedFrom }) =>
      Effect.sync(() => {
        seen.push({
          id: child.id,
          status: child.status,
          priorCount: snapshot.messages?.length ?? 0,
          message,
        });
        return {
          ok: true as const,
          id: continuedFrom,
          name: child.name,
          status: "completed" as const,
          childState: "completed" as const,
          continued: true as const,
          continuedFrom,
          result: okResult(child.name, `completed partial: ${message}`),
        };
      }),
    );
    partialReg.release();
    reg.finish({
      id: "parent.pricing-partial",
      name: "pricing-partial-worker",
      task: "Collect enterprise pricing",
      status: "partial",
      result: {
        subAgentName: "pricing-partial-worker",
        success: false,
        summary: "Found Pro tier ($20/mo), missing Enterprise",
        tokensUsed: 60,
        stepsCompleted: 2,
        completionStatus: "partial",
      },
      startedAt: Date.now() - 1000,
      finishedAt: Date.now(),
      snapshot: {
        messages: [
          { role: "user", content: "Collect enterprise pricing" },
          { role: "assistant", content: "Found Pro tier ($20/mo), missing Enterprise" },
        ],
        resultSummary: "Found Pro tier ($20/mo), missing Enterprise",
      },
    });

    const partialCont = (await runWithRegistry(reg, {
      action: "continue",
      id: "parent.pricing-partial",
      message: "Finish with enterprise tier or mark as custom quote",
    })) as { ok: boolean; continued: boolean; status: string; result?: SubAgentResult };
    expect(partialCont.ok).toBe(true);
    expect(partialCont.continued).toBe(true);
    expect(partialCont.status).toBe("completed");
    expect(partialCont.result?.summary).toContain("Finish with enterprise tier or mark as custom quote");

    expect(seen).toEqual([
      {
        id: "parent.pricing-fail",
        status: "failed",
        priorCount: 2,
        message: "Fallback: estimate pricing from public docs",
      },
      {
        id: "parent.pricing-partial",
        status: "partial",
        priorCount: 2,
        message: "Finish with enterprise tier or mark as custom quote",
      },
    ]);
  });

  it("FM-2: rejects continue on a stopped/cancelled subagent cleanly with reason not-resumable", async () => {
    const reg = makeChildAgents();
    let runnerCalled = false;
    const ctl = new RunController(new AbortController());
    const entry = reg.register({
      id: "parent.stopped-1",
      name: "cancelled-worker",
      task: "Long search",
      controller: ctl,
    });
    reg.registerContinuation("parent.stopped-1", ({ child, continuedFrom }) =>
      Effect.sync(() => {
        runnerCalled = true;
        return {
          ok: true as const,
          id: continuedFrom,
          name: child.name,
          status: "completed" as const,
          childState: "completed" as const,
          continued: true as const,
          continuedFrom,
        };
      }),
    );
    entry.release();
    reg.finish({
      id: "parent.stopped-1",
      name: "cancelled-worker",
      task: "Long search",
      status: "stopped",
      result: {
        subAgentName: "cancelled-worker",
        success: false,
        summary: "Sub-agent was stopped",
        tokensUsed: 10,
        stepsCompleted: 0,
        completionStatus: "failed",
      },
      startedAt: Date.now() - 500,
      finishedAt: Date.now(),
    });

    const res = (await runWithRegistry(reg, {
      action: "continue",
      id: "parent.stopped-1",
      message: "Try again",
    })) as { ok: boolean; reason: string; id?: string; name?: string; message: string };
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("not-resumable");
    expect(res.id).toBe("parent.stopped-1");
    expect(res.name).toBe("cancelled-worker");
    expect(runnerCalled).toBe(false);
  });

  it("wakes joinAllBackground immediately when user steering arrives instead of waiting for 300s timeout", async () => {
    const reg = makeChildAgents();
    const parentCtl = new RunController(new AbortController());
    const childCtl = new RunController(new AbortController());
    reg.register({ id: "parent.slow-1", name: "slow-worker", task: "Long work", controller: childCtl });
    reg.expectBackground("parent.slow-1");

    const wakeSignal = Effect.async<void>((resume) => {
      const off = parentCtl.onSteeringQueued(() => resume(Effect.void));
      return Effect.sync(off);
    });

    const startedAt = Date.now();
    const joined = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(reg.joinAllBackground(300_000, wakeSignal));
        yield* Effect.sleep("30 millis");
        const receipt = parentCtl.steer("change direction now");
        expect(receipt.accepted).toBe(true);
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isSuccess(exit)).toBe(true);
        return Exit.isSuccess(exit) ? exit.value : null;
      }),
    );
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1_000);
    expect(joined).not.toBeNull();
    expect(joined?.wokeBySteering).toBe(true);
    expect(joined?.timedOut).toBe(false);
    expect(joined?.stillRunning).toEqual([{ id: "parent.slow-1", name: "slow-worker" }]);
  }, 10_000);

  it("delivers parent->subagent steering via manage-agents and wakes child onSteeringQueued", async () => {
    const reg = makeChildAgents();
    const parentCtl = new RunController(new AbortController());
    const { own, controller } = makeChildController(parentCtl);
    reg.register({ id: "parent.child-1", name: "researcher", task: "Research", controller: own });

    let woke = false;
    const off = controller.onSteeringQueued!(() => {
      woke = true;
    });
    try {
      const out = String(
        await runWithRegistry(reg, {
          action: "steer",
          id: "parent.child-1",
          message: "Prioritize Q4 earnings",
        }),
      );
      expect(out).toContain("Steering message queued for researcher");
      expect(woke).toBe(true);
      const drained = controller.drainSteering!();
      expect(drained.map((m) => m.text)).toEqual(["Prioritize Q4 earnings"]);
    } finally {
      off();
    }
  });

  it("captures bounded messages snapshot from RunController noteCheckpoint", () => {
    const ctl = new RunController(new AbortController());
    ctl.noteCheckpoint(
      () =>
        JSON.stringify({
          state: {
            messages: [
              { role: "user", content: "hello" },
              { role: "assistant", content: "x".repeat(5_000) },
            ],
            steps: [],
            meta: {},
          },
        }),
      2,
    );
    const snap = ctl.captureMessagesSnapshot(10, 100);
    expect(snap).toHaveLength(2);
    expect(snap?.[0]).toEqual({ role: "user", content: "hello" });
    expect(String(snap?.[1]?.["content"])).toContain("[…truncated]");
  });
});
