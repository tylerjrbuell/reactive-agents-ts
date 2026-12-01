// Run: bun test packages/runtime/tests/seam-run-paused-event.test.ts --timeout 20000
//
// A run paused at a human gate publishes one `RunPaused` (core 4fbc5baf4), so
// traces record `run-paused` (trace 4bc575e21) and readers stop reading the
// paused segment as incomplete. `AgentCompleted` / `TaskCompleted` still do
// not fire on a pause (seam-paused-run-not-failed P1): the run has not ended.
//
// Pins:
//   R1 — finalizeRun on an approval pause publishes one RunPaused
//        { gate: "approval", toolName }, run-tree ids, no AgentCompleted.
//   R2 — finalizeRun on an interaction pause publishes one RunPaused
//        { gate: "interaction", interactionKind }.
//   R3 — finalizeRun on a terminal run publishes no RunPaused.
//   R4 — a real approval-paused run publishes one RunPaused on the bus and its
//        trace file holds a `run-paused` row.
//
// Red-on-cut: drop the RunPaused publish in engine/finalize/run-finalize.ts
// -> R1, R2, R4 red.
import { afterAll, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@reactive-agents/core";
import { ReactiveAgents } from "../src/builder.js";
import { finalizeRun } from "../src/engine/finalize/run-finalize.js";
import type { EbLike } from "../src/engine/runtime-context.js";
import { makeExecutionContext, makeRuntimeConfig, makeTask, makeTaskResult } from "../src/testing/index.js";

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const recordingBus = (): { eb: EbLike; events: AgentEvent[] } => {
  const events: AgentEvent[] = [];
  const eb: EbLike = {
    publish: (e: AgentEvent) => Effect.sync(() => void events.push(e)),
    on: (() => Effect.succeed(() => {})) as never,
  };
  return { eb, events };
};

const finalizeWith = (rails: Record<string, unknown>, success = false) => {
  const { eb, events } = recordingBus();
  const task = makeTask({
    metadata: { context: { runContext: { runId: "run-1", rootRunId: "root-1", parentRunId: "parent-1", depth: 1 } } },
  } as never);
  const result = { ...makeTaskResult({ success, metadata: { extensions: { kernelIteration: 3 } } }), ...rails };
  return Effect.runPromise(
    finalizeRun({
      ctx: makeExecutionContext({ iteration: 9 }),
      task,
      config: makeRuntimeConfig(),
      eb,
      result,
      executionStartMs: Date.now() - 5,
      entropyLog: [],
      executionSucceeded: success,
    }),
  ).then(() => events);
};

const pausedOf = (events: readonly AgentEvent[]) =>
  events.filter((e): e is Extract<AgentEvent, { _tag: "RunPaused" }> => e._tag === "RunPaused");

describe("seam: a paused run publishes RunPaused", () => {
  it("R1: approval pause -> one RunPaused (gate approval, toolName, run-tree ids), no terminal event", async () => {
    const events = await finalizeWith({ awaitingApprovalFor: { gateId: "g", toolName: "risky-tool", args: {} } });
    const paused = pausedOf(events);
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatchObject({
      taskId: "t-1",
      gate: "approval",
      toolName: "risky-tool",
      iteration: 3,
      rootRunId: "root-1",
      parentRunId: "parent-1",
      depth: 1,
    });
    expect(paused[0]!.interactionKind).toBeUndefined();
    expect(paused[0]!.durationMs).toBeGreaterThanOrEqual(0);
    expect(events.filter((e) => e._tag === "AgentCompleted" || e._tag === "TaskCompleted")).toEqual([]);
  });

  it("R2: interaction pause -> one RunPaused (gate interaction, interactionKind)", async () => {
    const events = await finalizeWith({
      awaitingInteractionFor: { interactionId: "i1", kind: "form", prompt: "Which?", schemaJson: "{}" },
    });
    const paused = pausedOf(events);
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatchObject({ gate: "interaction", interactionKind: "form", iteration: 3 });
    expect(paused[0]!.toolName).toBeUndefined();
  });

  it("R3: a terminal run publishes no RunPaused", async () => {
    const events = await finalizeWith({}, true);
    expect(pausedOf(events)).toEqual([]);
    expect(events.some((e) => e._tag === "AgentCompleted")).toBe(true);
  });

  it("R4: a real approval-paused run publishes RunPaused and its trace holds run-paused", async () => {
    const traceDir = tempDir("ra-run-paused-trace-");
    const runsDir = tempDir("ra-run-paused-runs-");
    const agent = await ReactiveAgents.create()
      .withName("run-paused-event")
      .withProvider("test")
      .withTestScenario([{ toolCall: { name: "risky-tool", args: { input: "go" } } }] as never)
      .withTools({
        tools: [
          {
            definition: {
              name: "risky-tool",
              description: "Mutates state — requires approval.",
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
      .withObservability({ tracing: { dir: traceDir } })
      .build();
    const events: AgentEvent[] = [];
    const unsubscribe = await agent.subscribe((e) => {
      events.push(e);
    });
    try {
      const result = await agent.run("Use the risky tool with input go");
      expect(result.status).toBe("awaiting-approval");
    } finally {
      unsubscribe();
      await agent.dispose();
    }
    const paused = pausedOf(events);
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatchObject({ gate: "approval", toolName: "risky-tool" });

    const rows: { kind?: string; gate?: string; toolName?: string }[] = [];
    for (const name of readdirSync(traceDir)) {
      if (!name.endsWith(".jsonl")) continue;
      for (const line of readFileSync(join(traceDir, name), "utf8").split("\n")) {
        if (line.trim()) rows.push(JSON.parse(line));
      }
    }
    const tracePaused = rows.filter((r) => r.kind === "run-paused");
    expect(tracePaused).toHaveLength(1);
    expect(tracePaused[0]).toMatchObject({ gate: "approval", toolName: "risky-tool" });
  }, 30_000);
});
