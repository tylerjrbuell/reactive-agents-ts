// Run: bun test packages/runtime/tests/seam-run-control-wiring.test.ts --timeout 20000
/**
 * Seam pins for core's run-control contracts in the runtime (2026-12-01,
 * runtime-run-control-wiring mission):
 *   1. A tool effect a pause, stop or terminate cut off is persisted with
 *      status `interrupted` and the verb (`run_effects.interrupt_kind`), and a
 *      store created before that column existed gains it.
 *   2. Resume treats `interrupted` like `executing`: ambiguous, never injected
 *      as a recorded result, stamped `ambiguous-then-replayed` on the receipt;
 *      a continuation's journal copy keeps the status and the verb.
 *   3. The controller's control timeline publishes on the EventBus as
 *      `RunControlRequested` / `RunControlApplied` with the run's `taskId`
 *      (`RunController.publishControlTo`, bound by the streaming engine).
 */
import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { AgentEvent, ToolEffectSpec } from "@reactive-agents/core";
import { Database } from "@reactive-agents/runtime-shim";
import { ReactiveAgents } from "../src/builder.js";
import type { ReactiveAgent } from "../src/reactive-agent.js";
import { installDurableCheckpointing, RunController, type RunControlBusEvent } from "../src/run-controller.js";
import { RunStoreLive, RunStoreService, type ToolEffectRow } from "../src/services/run-store.js";
import { reconcileToolEffects } from "../src/agent/durable-facade.js";
import { carryToolEffects } from "../src/engine/durable-resume.js";

const withTempDb = async <A>(f: (dbPath: string) => Promise<A>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "ra-run-control-"));
  try {
    return await f(join(dir, "runs.db"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const listEffects = (dbPath: string, runId: string): Promise<readonly ToolEffectRow[]> =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* RunStoreService).listToolEffects(runId);
    }).pipe(Effect.provide(RunStoreLive(dbPath))),
  );

const spec: ToolEffectSpec = { effectId: "fx-1", toolName: "send-email", toolCallId: "c1", iteration: 2, argsJson: '{"to":"a"}' };

describe("interrupted tool effects in the durable journal", () => {
  it("persists status interrupted with the verb that cut the call off", async () => {
    await withTempDb(async (dbPath) => {
      const ctrl = new RunController(new AbortController());
      const durable = installDurableCheckpointing(ctrl, { runId: "r1", runStoreLayer: RunStoreLive(dbPath), checkpointEvery: 1 });
      await ctrl.onToolEffectStart!(spec);
      await ctrl.onToolEffectEnd!(spec, { status: "interrupted", kind: "terminate" });
      await durable.flush();
      const rows = await listEffects(dbPath, "r1");
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe("interrupted");
      expect(rows[0]!.interruptKind).toBe("terminate");
      expect(rows[0]!.resultContent).toBeUndefined();
      expect(rows[0]!.errorText).toBeUndefined();
    });
  });

  it("an interrupted outcome without a verb keeps no interruptKind", async () => {
    await withTempDb(async (dbPath) => {
      const ctrl = new RunController(new AbortController());
      installDurableCheckpointing(ctrl, { runId: "r2", runStoreLayer: RunStoreLive(dbPath), checkpointEvery: 1 });
      await ctrl.onToolEffectStart!(spec);
      await ctrl.onToolEffectEnd!(spec, { status: "interrupted" });
      const rows = await listEffects(dbPath, "r2");
      expect(rows[0]!.status).toBe("interrupted");
      expect("interruptKind" in rows[0]!).toBe(false);
    });
  });

  it("a store created before interrupt_kind existed gains the column", async () => {
    await withTempDb(async (dbPath) => {
      const db = new Database(dbPath);
      db.exec(
        `CREATE TABLE run_effects (run_id TEXT NOT NULL, effect_id TEXT NOT NULL, tool_name TEXT NOT NULL,
          tool_call_id TEXT NOT NULL, iteration INTEGER NOT NULL, args_json TEXT NOT NULL, status TEXT NOT NULL,
          result_content TEXT, error_text TEXT, created_at INTEGER NOT NULL, committed_at INTEGER,
          PRIMARY KEY (run_id, effect_id))`,
      );
      db.close();
      const ctrl = new RunController(new AbortController());
      installDurableCheckpointing(ctrl, { runId: "r3", runStoreLayer: RunStoreLive(dbPath), checkpointEvery: 1 });
      await ctrl.onToolEffectStart!(spec);
      await ctrl.onToolEffectEnd!(spec, { status: "interrupted", kind: "stop" });
      const rows = await listEffects(dbPath, "r3");
      expect(rows[0]!.interruptKind).toBe("stop");
    });
  });
});

describe("resume treats interrupted as ambiguous", () => {
  const row = (status: ToolEffectRow["status"]): ToolEffectRow => ({
    runId: "r",
    effectId: `fx-${status}`,
    toolName: "send-email",
    toolCallId: `c-${status}`,
    iteration: 3,
    argsJson: `{"status":"${status}"}`,
    status,
    ...(status === "succeeded" ? { resultContent: "sent" } : {}),
    ...(status === "interrupted" ? { interruptKind: "terminate" as const } : {}),
    createdAt: 1,
  });

  it("is never injected and stamps ambiguous-then-replayed, like executing", () => {
    const { recoveredMap, receiptEffects } = reconcileToolEffects([row("interrupted"), row("executing"), row("succeeded")], 3);
    expect([...recoveredMap.values()].map((r) => r.status)).toEqual(["succeeded"]);
    const byId = new Map(receiptEffects.map((e) => [e.effectId, e.status]));
    expect(byId.get("fx-interrupted")).toBe("ambiguous-then-replayed");
    expect(byId.get("fx-executing")).toBe("ambiguous-then-replayed");
    expect(byId.get("fx-succeeded")).toBe("recovered");
  });

  it("a continuation's journal copy keeps the status and the verb", async () => {
    await withTempDb(async (dbPath) => {
      await Effect.runPromise(carryToolEffects({ dbPath, toRunId: "r-next", rows: [row("interrupted")] }));
      const rows = await listEffects(dbPath, "r-next");
      expect(rows[0]!.status).toBe("interrupted");
      expect(rows[0]!.interruptKind).toBe("terminate");
    });
  });
});

describe("run control on the EventBus", () => {
  it("publishControlTo sends earlier entries first, stamps taskId, then streams; a throwing sink is ignored", async () => {
    const ctrl = new RunController(new AbortController());
    ctrl.pause();
    const seen: RunControlBusEvent[] = [];
    ctrl.publishControlTo("t-1", (e) => seen.push(e));
    expect(seen.map((e) => `${e._tag}:${e.kind}:${e.taskId}`)).toEqual(["RunControlRequested:pause:t-1"]);
    // checkpoint() applies the pause before it waits for resume().
    const boundary = ctrl.checkpoint();
    expect(seen.map((e) => `${e._tag}:${e.kind}`)).toEqual(["RunControlRequested:pause", "RunControlApplied:pause"]);
    ctrl.resume();
    await boundary;
    expect(seen).toHaveLength(2);
  });

  it("a rebind publishes later entries under the new task only, never twice", () => {
    const ctrl = new RunController(new AbortController());
    const first: RunControlBusEvent[] = [];
    const second: RunControlBusEvent[] = [];
    ctrl.publishControlTo("t-1", (e) => first.push(e));
    ctrl.pause();
    ctrl.publishControlTo("t-2", () => {
      throw new TypeError("sink bug");
    });
    ctrl.publishControlTo("t-2", (e) => second.push(e));
    ctrl.stop();
    expect(first.map((e) => e.kind)).toEqual(["pause"]);
    expect(second.map((e) => `${e._tag}:${e.kind}:${e.taskId}`)).toEqual(["RunControlRequested:stop:t-2"]);
    expect(ctrl.status()).toBe("stopped");
  });

  it("settledCancelReason waits for the terminate to take effect, bounded; no open terminate resolves at once", async () => {
    const ctrl = new RunController(new AbortController());
    ctrl.terminate("bye");
    let settled = false;
    const reason = ctrl.settledCancelReason(5_000).then((r) => {
      settled = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    ctrl.markControlApplied("terminate");
    expect(await reason).toBe("bye");
    // Applied already: at once.
    expect(await ctrl.settledCancelReason(5_000)).toBe("bye");
    // Never applied: the bound releases it.
    const stuck = new RunController(new AbortController());
    stuck.terminate();
    const t0 = Date.now();
    expect(await stuck.settledCancelReason(30)).toBe("Cancelled");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    // A caller's own abort (no terminate request): at once.
    const plain = new AbortController();
    plain.abort("caller");
    expect(await new RunController(plain).settledCancelReason(5_000)).toBe("caller");
  });

  /** An agent whose first step calls a tool that waits `toolMs`; `toolStarted` settles when it starts. */
  const slowToolAgent = async (name: string, toolMs: number) => {
    let releaseTool: () => void = () => undefined;
    const toolStarted = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    const agent = await ReactiveAgents.create()
      .withName(name)
      .withTools({
        tools: [
          {
            definition: {
              name: "slow-tool",
              description: "Waits a little",
              parameters: [{ name: "input", type: "string" as const, description: "Input", required: true }],
              riskLevel: "low" as const,
              timeoutMs: 10_000,
              requiresApproval: false,
              source: "function" as const,
            },
            handler: () =>
              Effect.sync(() => releaseTool()).pipe(Effect.zipRight(Effect.sleep(toolMs)), Effect.as("done")),
          },
        ],
      })
      .withReasoning()
      .withMaxIterations(6)
      .withTestScenario([
        { toolCall: { id: "c1", name: "slow-tool", args: { input: "x" } } },
        { toolCall: { id: "c2", name: "slow-tool", args: { input: "y" } } },
        { text: "FINAL ANSWER: done" },
      ])
      .build();
    return { agent, toolStarted };
  };

  /** Run with `verb` fired once the tool starts; the control and terminal tags as streamed. */
  const streamTags = async (handle: ReturnType<ReactiveAgent["runStream"]>, toolStarted: Promise<void>, verb: () => void) => {
    void toolStarted.then(verb);
    const streamed: string[] = [];
    for await (const ev of handle) {
      if (ev._tag === "RunControlRequested" || ev._tag === "RunControlApplied") streamed.push(`${ev._tag}:${ev.kind}`);
      if (ev._tag === "StreamCompleted" || ev._tag === "StreamCancelled" || ev._tag === "StreamError") streamed.push(ev._tag);
    }
    return streamed;
  };

  it("terminate(): the stream ends Requested, Applied (latency in the bound), then StreamCancelled", async () => {
    const { agent, toolStarted } = await slowToolAgent("run-control-terminate-stream", 3_000);
    try {
      const handle = agent.runStream("do the task");
      const streamed = await streamTags(handle, toolStarted, () => handle.terminate());
      expect(streamed).toEqual(["RunControlRequested:terminate", "RunControlApplied:terminate", "StreamCancelled"]);
      const applied = handle.controlEvents().find((e) => e._tag === "RunControlApplied");
      expect(applied?._tag === "RunControlApplied" ? applied.latencyMs : Infinity).toBeLessThan(500);
    } finally {
      await agent.dispose();
    }
  }, 15_000);

  it("a streamed run's stop() yields Requested, Applied, terminal in order and publishes both with taskId and latencyMs", async () => {
    const { agent, toolStarted } = await slowToolAgent("run-control-bus", 150);
    const bus: AgentEvent[] = [];
    const unsub = await agent.subscribe((event) => {
      if (event._tag === "RunControlRequested" || event._tag === "RunControlApplied" || event._tag === "AgentStreamStarted") bus.push(event);
    });
    try {
      const handle = agent.runStream("do the task");
      const streamed = await streamTags(handle, toolStarted, () => handle.stop());
      // On runStream: Requested, then Applied, then the terminal event.
      expect(streamed).toEqual(["RunControlRequested:stop", "RunControlApplied:stop", "StreamCompleted"]);
      // Bus publishes are forked; give them a tick.
      await new Promise((r) => setTimeout(r, 20));
      const started = bus.find((e) => e._tag === "AgentStreamStarted");
      expect(started).toBeDefined();
      const taskId = (started as Extract<AgentEvent, { _tag: "AgentStreamStarted" }>).taskId;
      const control = bus.filter(
        (e): e is Extract<AgentEvent, { _tag: "RunControlRequested" | "RunControlApplied" }> =>
          e._tag === "RunControlRequested" || e._tag === "RunControlApplied",
      );
      expect(control.map((e) => `${e._tag}:${e.kind}`)).toEqual(["RunControlRequested:stop", "RunControlApplied:stop"]);
      expect(control.every((e) => e.taskId === taskId)).toBe(true);
      const appliedStop = control[1] as Extract<AgentEvent, { _tag: "RunControlApplied" }>;
      expect(appliedStop.requestedAt).toBe(control[0]!.requestedAt);
      expect(appliedStop.latencyMs).toBe(appliedStop.appliedAt - appliedStop.requestedAt);
      expect(appliedStop.latencyMs).toBeGreaterThanOrEqual(0);
      // The bus carries exactly the handle's own timeline.
      expect(handle.controlEvents()).toHaveLength(2);
    } finally {
      unsub();
      await agent.dispose();
    }
  }, 15_000);
});
