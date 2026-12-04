// Run: bun run repo test packages/runtime/tests/seam-steer.test.ts
//
// Seam pin: steering a live run. RunController owns the FIFO queue and is the
// kernel's `drainSteering`; RunHandle.steer / agent.steer queue into it. Zero
// tokens: the scripted test provider answers every call.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { ReactiveAgents } from "../src/builder.js";
import { RunController } from "../src/run-controller.js";
import { MAX_STEERING_CHARS, MAX_STEERING_QUEUE } from "../src/engine/steering-queue.js";
import type { AgentStreamEvent } from "../src/stream-types.js";
import type { RunHandle } from "../src/run-controller.js";

type Receipt = ReturnType<RunHandle["steer"]>;

const probeTool = (onCall: () => void) => ({
  definition: {
    name: "probe-tool",
    description: "Reads a probe value.",
    parameters: [{ name: "input", type: "string" as const, description: "Input", required: false }],
    riskLevel: "low" as const,
    requiresApproval: false,
    timeoutMs: 5_000,
    source: "function" as const,
  },
  handler: () => Effect.sync(() => { onCall(); return "probe ok"; }),
});

const buildAgent = (onCall: () => void) =>
  ReactiveAgents.create()
    .withName("steer-seam")
    .withProvider("test")
    .withTestScenario([
      { toolCall: { name: "probe-tool", args: { input: "a" } } },
      { toolCall: { name: "probe-tool", args: { input: "b" } } },
      { text: "FINAL ANSWER: done" },
    ] as never)
    .withTools({ tools: [probeTool(onCall)] })
    .withReasoning({ defaultStrategy: "reactive" })
    .withRequiredTools({ adaptive: false })
    .withMaxIterations(6)
    .build();

const drive = async (handle: RunHandle): Promise<AgentStreamEvent[]> => {
  const events: AgentStreamEvent[] = [];
  for await (const e of handle) events.push(e);
  return events;
};

const iterations = (events: readonly AgentStreamEvent[]): number =>
  events.filter((e) => e._tag === "IterationProgress").length;

describe("seam: steering a live run", () => {
  it("applies a steer made inside a tool at the next model call, adds no iteration, and closes at the end", async () => {
    let steerNow: () => Receipt = () => ({ accepted: false, reason: "no-live-run" });
    let receipt: Receipt | undefined;
    let fired = false;
    const agent = await buildAgent(() => {
      if (!fired) { fired = true; receipt = steerNow(); }
    });
    const exchanges: string[] = [];
    const bus: string[] = [];
    try {
      await agent.subscribe("LLMExchangeEmitted" as never, ((e: { messages?: unknown }) => {
        exchanges.push(JSON.stringify(e.messages));
      }) as never);
      await agent.subscribe("UserSteeringQueued" as never, ((e: { id: string; text: string }) => { bus.push(`queued:${e.id}:${e.text}`); }) as never);
      await agent.subscribe("UserSteeringApplied" as never, ((e: { id: string; iteration: number }) => { bus.push(`applied:${e.id}:${e.iteration}`); }) as never);

      // Control: the same run with no steer, to count iterations.
      let control: AgentStreamEvent[] = [];
      {
        const c = await buildAgent(() => undefined);
        try { control = await drive(c.runStream("use the probe tool twice")); } finally { await c.dispose(); }
      }

      const handle = agent.runStream("use the probe tool twice");
      steerNow = () => handle.steer("STEER-X please focus on b");
      const events = await drive(handle);

      expect(receipt?.accepted).toBe(true);
      // Iteration 1's prompt has no steer; the first model call after the steering boundary does.
      const firstWith = exchanges.findIndex((m) => m.includes("STEER-X"));
      expect(firstWith).toBeGreaterThan(0);
      expect(exchanges.slice(0, firstWith).some((m) => m.includes("STEER-X"))).toBe(false);
      expect(exchanges[firstWith]).toContain('"role":"user"');
      // No extra iteration for the steer.
      expect(iterations(events)).toBe(iterations(control));
      // Stream + bus both announce it, tied by id.
      const applied = events.find((e) => e._tag === "SteeringApplied");
      expect(applied).toBeDefined();
      if (receipt?.accepted !== true || applied?._tag !== "SteeringApplied") throw new Error("steer not applied");
      const steerId = receipt.id;
      expect(applied.id).toBe(steerId);
      expect(applied.iteration).toBeGreaterThanOrEqual(2);
      await new Promise((r) => setTimeout(r, 25));
      expect(bus.some((b) => b.startsWith(`queued:${steerId}:STEER-X`))).toBe(true);
      expect(bus.some((b) => b.startsWith(`applied:${steerId}:${applied.iteration}`))).toBe(true);
      // Fully applied: nothing left over.
      const completed = events.find((e) => e._tag === "StreamCompleted");
      expect(completed?._tag === "StreamCompleted" && completed.unconsumedSteering).toBeFalsy();
      // After the run ended the handle and the agent both refuse.
      expect(handle.steer("late")).toEqual({ accepted: false, reason: "no-live-run" });
      expect(agent.steer("unknown-run", "late")).toEqual({ accepted: false, reason: "no-live-run" });
    } finally {
      await agent.dispose();
    }
  }, 60_000);

  it("agent.steer reaches a live run by the task id its bus events carry", async () => {
    let viaAgent: Receipt | undefined;
    let taskId = "";
    let fired = false;
    const holder: { agent?: { steer: (id: string, t: string) => Receipt } } = {};
    const agent = await buildAgent(() => {
      if (!fired) { fired = true; viaAgent = holder.agent?.steer(taskId, "via-agent"); }
    });
    holder.agent = agent;
    try {
      await agent.subscribe("AgentStreamStarted" as never, ((e: { taskId: string }) => { taskId = e.taskId; }) as never);
      const events = await drive(agent.runStream("use the probe tool twice"));
      expect(viaAgent?.accepted).toBe(true);
      expect(events.some((e) => e._tag === "SteeringApplied")).toBe(true);
    } finally {
      await agent.dispose();
    }
  }, 60_000);

  it("a stop leaves queued steering unconsumed", async () => {
    let handle: RunHandle | undefined;
    let receipt: Receipt | undefined;
    const agent = await buildAgent(() => {
      receipt = handle?.steer("late-steer");
      handle?.stop();
    });
    try {
      handle = agent.runStream("use the probe tool twice");
      const events = await drive(handle);
      expect(receipt?.accepted).toBe(true);
      const done = events.find((e) => e._tag === "StreamCompleted");
      if (done?._tag !== "StreamCompleted") throw new Error("no StreamCompleted");
      expect(done.unconsumedSteering?.map((m) => m.text)).toEqual(["late-steer"]);
      expect(events.some((e) => e._tag === "SteeringApplied")).toBe(false);
    } finally {
      await agent.dispose();
    }
  }, 60_000);
});

describe("seam: the steering queue", () => {
  it("is FIFO, bounded, and rejects with a typed reason", () => {
    const ctl = new RunController(new AbortController());
    const ids: string[] = [];
    for (let i = 0; i < MAX_STEERING_QUEUE; i++) {
      const r = ctl.steer(`m${i}`);
      expect(r.accepted).toBe(true);
      if (r.accepted) ids.push(r.id);
    }
    expect(ctl.steer("one too many")).toEqual({ accepted: false, reason: "queue-full" });
    expect(ctl.steer("x".repeat(MAX_STEERING_CHARS + 1))).toEqual({ accepted: false, reason: "too-long" });
    expect(ctl.steer("   ")).toEqual({ accepted: false, reason: "empty" });
    const drained = ctl.drainSteering();
    expect(drained.map((m) => m.text)).toEqual(Array.from({ length: MAX_STEERING_QUEUE }, (_, i) => `m${i}`));
    expect(drained.map((m) => m.id)).toEqual(ids);
    expect(ctl.drainSteering()).toEqual([]);
  });

  it("a paused run keeps its queue; a stopped run accepts none", () => {
    const ctl = new RunController(new AbortController());
    ctl.pause();
    expect(ctl.steer("while paused").accepted).toBe(true);
    ctl.resume();
    expect(ctl.drainSteering().map((m) => m.text)).toEqual(["while paused"]);
    ctl.steer("pending");
    ctl.stop();
    expect(ctl.steer("after stop")).toEqual({ accepted: false, reason: "no-live-run" });
    expect(ctl.takeUnconsumedSteering()?.map((m) => m.text)).toEqual(["pending"]);
  });
});
