// Run: bun run repo test packages/runtime/tests/seam-shared-steerable-registry.test.ts
//
// Seam pin: the steerable-run registry is shared by every agent in the process,
// so an agent that did not start a run can steer it by id (per-request agents,
// gateway and channel steering). Isolation holds: a live id is never taken over,
// two concurrent runs never cross, and a finished run answers no-live-run.
// Zero tokens: the scripted test provider answers every call.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { ReactiveAgents } from "../src/builder.js";
import { RunController } from "../src/run-controller.js";
import { makeSteerableRuns, processSteerableRuns } from "../src/engine/steerable-runs.js";
import type { RunHandle } from "../src/run-controller.js";

type Receipt = ReturnType<RunHandle["steer"]>;

const probeTool = (onCall: () => Promise<void>) => ({
  definition: {
    name: "probe-tool",
    description: "Reads a probe value.",
    parameters: [{ name: "input", type: "string" as const, description: "Input", required: false }],
    riskLevel: "low" as const,
    requiresApproval: false,
    timeoutMs: 5_000,
    source: "function" as const,
  },
  handler: () => Effect.promise(async () => { await onCall(); return "probe ok"; }),
});

const buildAgent = (name: string, onCall: () => Promise<void>) =>
  ReactiveAgents.create()
    .withName(name)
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

const drain = async (handle: RunHandle): Promise<string[]> => {
  const tags: string[] = [];
  for await (const e of handle) tags.push(e._tag);
  return tags;
};

describe("seam: shared steerable registry", () => {
  it("a different agent instance steers a live run by id; after the run it answers no-live-run", async () => {
    const holder: { other?: { steer: (id: string, t: string) => Receipt }; taskId: string; receipt?: Receipt } = { taskId: "" };
    let fired = false;
    const starter = await buildAgent("starter", async () => {
      if (!fired) { fired = true; holder.receipt = holder.other?.steer(holder.taskId, "STEER-CROSS"); }
    });
    const other = await buildAgent("other", async () => undefined);
    holder.other = other;
    try {
      await starter.subscribe("AgentStreamStarted" as never, ((e: { taskId: string }) => { holder.taskId = e.taskId; }) as never);
      const exchanges: string[] = [];
      await starter.subscribe("LLMExchangeEmitted" as never, ((e: { messages?: unknown }) => { exchanges.push(JSON.stringify(e.messages)); }) as never);
      const tags = await drain(starter.runStream("use the probe tool twice"));
      expect(holder.receipt?.accepted).toBe(true);
      expect(tags).toContain("SteeringApplied");
      expect(exchanges.some((m) => m.includes("STEER-CROSS"))).toBe(true);
      expect(other.steer(holder.taskId, "late")).toEqual({ accepted: false, reason: "no-live-run" });
      expect(starter.steer(holder.taskId, "late")).toEqual({ accepted: false, reason: "no-live-run" });
    } finally {
      await starter.dispose();
      await other.dispose();
    }
  }, 60_000);

  it("two concurrent runs do not cross: a steer by one id reaches only that run", async () => {
    const taskIds: string[] = [];
    const seen: Record<string, string[]> = { a: [], b: [] };
    const gate: { release?: () => void; wait: Promise<void> } = { wait: Promise.resolve() };
    gate.wait = new Promise<void>((r) => { gate.release = r; });
    let firstToolCalls = 0;
    const agentA = await buildAgent("run-a", async () => {
      firstToolCalls++;
      if (firstToolCalls === 1) await gate.wait;
    });
    let bToolCalls = 0;
    const agentB = await buildAgent("run-b", async () => {
      bToolCalls++;
      if (bToolCalls === 1) await gate.wait;
    });
    try {
      await agentA.subscribe("AgentStreamStarted" as never, ((e: { taskId: string }) => { taskIds[0] = e.taskId; }) as never);
      await agentB.subscribe("AgentStreamStarted" as never, ((e: { taskId: string }) => { taskIds[1] = e.taskId; }) as never);
      await agentA.subscribe("LLMExchangeEmitted" as never, ((e: { messages?: unknown }) => { seen.a!.push(JSON.stringify(e.messages)); }) as never);
      await agentB.subscribe("LLMExchangeEmitted" as never, ((e: { messages?: unknown }) => { seen.b!.push(JSON.stringify(e.messages)); }) as never);
      const handleA = agentA.runStream("use the probe tool twice");
      const doneA = drain(handleA);
      while (taskIds[0] === undefined || firstToolCalls < 1) await new Promise((r) => setTimeout(r, 5));
      const handleB = agentB.runStream("use the probe tool twice");
      const doneB = drain(handleB);
      while (taskIds[1] === undefined) await new Promise((r) => setTimeout(r, 5));
      expect(taskIds[0]).not.toBe(taskIds[1]);
      // Steer run B's id through agent A; run A is paused in its tool.
      expect(agentA.steer(taskIds[1]!, "ONLY-FOR-B").accepted).toBe(true);
      gate.release?.();
      await Promise.all([doneA, doneB]);
      expect(seen.b!.some((m) => m.includes("ONLY-FOR-B"))).toBe(true);
      expect(seen.a!.some((m) => m.includes("ONLY-FOR-B"))).toBe(false);
    } finally {
      gate.release?.();
      await agentA.dispose();
      await agentB.dispose();
    }
  }, 60_000);

  it("a live id is never taken over by a second run", () => {
    const registry = makeSteerableRuns();
    const first = new RunController(new AbortController());
    const second = new RunController(new AbortController());
    const releaseFirst = registry.register(["dup"], first);
    const releaseSecond = registry.register(["dup"], second);
    expect(registry.steer("dup", "x").accepted).toBe(true);
    expect(first.drainSteering().map((m) => m.text)).toEqual(["x"]);
    expect(second.drainSteering()).toEqual([]);
    releaseSecond();
    expect(registry.ids()).toEqual(["dup"]);
    releaseFirst();
    expect(registry.ids()).toEqual([]);
  });

  it("every call returns the one process registry", () => {
    expect(processSteerableRuns()).toBe(processSteerableRuns());
  });
});
