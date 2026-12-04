// Run: bun test packages/runtime/tests/seam-run-receipt-event.test.ts --timeout 20000
//
// A terminal run publishes one core `RunReceiptRecorded` carrying the same
// receipt the caller gets, from run() and from runStream(), so a bus observer
// (a Cortex reporter) sees the receipt. A paused run publishes none.
//
// Pins:
//   R1 — run(): exactly one RunReceiptRecorded; receipt equals result.receipt.
//   R2 — runStream(): exactly one; receipt equals StreamCompleted.receipt.
//   R3 — an approval-paused run publishes none.
//   R4 — a throwing subscriber does not fail the run.
//
// Red-on-cut: drop publishRunReceipt in agent/run-task-effect.ts -> R1, R4 red;
// in engine/execute-stream.ts -> R2 red.
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@reactive-agents/core";
import { ReactiveAgents } from "../src/builder.js";

type Recorded = Extract<AgentEvent, { _tag: "RunReceiptRecorded" }>;
const recordedOf = (events: readonly AgentEvent[]): Recorded[] =>
  events.filter((e): e is Recorded => e._tag === "RunReceiptRecorded");

const build = () =>
  ReactiveAgents.create().withName("receipt-event").withProvider("test").withTestScenario([{ text: "forty-two" }]).build();

describe("seam: a terminal run publishes RunReceiptRecorded", () => {
  it("R1: run() publishes one event whose receipt equals result.receipt", async () => {
    const agent = await build();
    const events: AgentEvent[] = [];
    const unsubscribe = await agent.subscribe((e) => {
      events.push(e);
    });
    try {
      const result = await agent.run("What is the answer?");
      expect(result.receipt).toBeDefined();
      const recorded = recordedOf(events);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.receipt).toEqual(result.receipt!);
      expect(recorded[0]!.taskId).toBe(result.taskId);
      expect(recorded[0]!.agentId).toBe(result.agentId);
      expect(recorded[0]!.redacted).toBeUndefined();
    } finally {
      unsubscribe();
      await agent.dispose();
    }
  }, 30_000);

  it("R2: runStream() publishes one event whose receipt equals StreamCompleted.receipt", async () => {
    const agent = await build();
    const events: AgentEvent[] = [];
    const unsubscribe = await agent.subscribe((e) => {
      events.push(e);
    });
    try {
      let streamed: unknown;
      for await (const ev of agent.runStream("What is the answer?")) {
        if (ev._tag === "StreamCompleted") streamed = ev.receipt;
      }
      expect(streamed).toBeDefined();
      const recorded = recordedOf(events);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.receipt).toEqual(streamed as never);
    } finally {
      unsubscribe();
      await agent.dispose();
    }
  }, 30_000);

  it("R3: an approval-paused run publishes no RunReceiptRecorded", async () => {
    const runsDir = mkdtempSync(join(tmpdir(), "ra-receipt-event-runs-"));
    const agent = await ReactiveAgents.create()
      .withName("receipt-event-paused")
      .withProvider("test")
      .withTestScenario([{ toolCall: { name: "risky-tool", args: { input: "go" } } }] as never)
      .withTools({
        tools: [
          {
            definition: {
              name: "risky-tool",
              description: "Mutates state, requires approval.",
              parameters: [{ name: "input", type: "string" as const, description: "Input", required: true }],
              riskLevel: "high" as const,
              requiresApproval: true,
              timeoutMs: 5_000,
              source: "function" as const,
            },
            handler: () => Effect.succeed("ran"),
          },
        ],
      })
      .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
      .withMaxIterations(4)
      .withDurableRuns({ dir: runsDir, checkpointEvery: 1 })
      .withApprovalPolicy({ tools: ["risky-tool"], mode: "detach" })
      .build();
    const events: AgentEvent[] = [];
    const unsubscribe = await agent.subscribe((e) => {
      events.push(e);
    });
    try {
      const result = await agent.run("Use the risky tool with input go");
      expect(result.status).toBe("awaiting-approval");
      expect(recordedOf(events)).toEqual([]);
    } finally {
      unsubscribe();
      await agent.dispose();
      rmSync(runsDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("R4: a throwing subscriber does not fail the run", async () => {
    const agent = await build();
    const unsubscribe = await agent.subscribe((e) => {
      if (e._tag === "RunReceiptRecorded") throw new Error("subscriber blew up");
    });
    try {
      const result = await agent.run("What is the answer?");
      expect(result.success).toBe(true);
      expect(result.receipt).toBeDefined();
    } finally {
      unsubscribe();
      await agent.dispose();
    }
  }, 30_000);
});
