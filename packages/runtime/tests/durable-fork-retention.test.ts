// Run: bun test packages/runtime/tests/durable-fork-retention.test.ts --timeout 30000
//
// A finished durable run stays forkable at every recorded iteration. Before
// 2026-12-02 the retention default compacted a `completed` run to its LAST
// checkpoint at the start of the next run of the same store, and a fork child
// IS such a run: the first fork of iteration 1 worked, every later one failed
// with "No checkpoint at or before iteration 1" (Cortex fork audit).
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReactiveAgents } from "../src/builder.js";

const echoDef = {
  name: "echo-tool",
  description: "Echo",
  parameters: [{ name: "input", type: "string" as const, description: "Input", required: true }],
  riskLevel: "low" as const,
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function" as const,
};

const scenario = [
  { toolCall: { name: "echo-tool", args: { input: "a" } } },
  { toolCall: { name: "echo-tool", args: { input: "b" } } },
  { toolCall: { name: "echo-tool", args: { input: "c" } } },
  { text: "FINAL ANSWER: done" },
];

const build = (dir: string) =>
  ReactiveAgents.create()
    .withName("fork-retention")
    .withTestScenario(scenario)
    .withTools({ tools: [{ definition: echoDef, handler: (a) => Effect.succeed(`echoed: ${a.input}`) }] })
    .withReasoning()
    .withMaxIterations(8)
    .withDurableRuns({ dir })
    .build();

describe("durable retention keeps finished runs forkable", () => {
  it("fork at iteration 1, build again and run, fork at iteration 1 again: both succeed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-fork-ret-"));
    try {
      const agent = await build(dir);
      let sourceRunId: string;
      try {
        for await (const _e of agent.runStream("echo three times")) void _e;
        sourceRunId = (await agent.listRuns())[0]!.runId;
        const first = await agent.fork(sourceRunId, { at: 1 });
        expect(first.receipt?.forkedFrom).toBe(sourceRunId);
      } finally {
        await agent.dispose();
      }

      // A second build of the same agent id runs a task against the same store.
      const again = await build(dir);
      try {
        for await (const _e of again.runStream("another turn")) void _e;
        const second = await again.fork(sourceRunId, { at: 1 });
        expect(second.receipt?.forkedFrom).toBe(sourceRunId);
        const forks = (await again.listRuns()).filter((r) => r.forkedFrom === sourceRunId);
        expect(forks.length).toBe(2);
        expect(forks.every((r) => r.forkedAtIteration === 1)).toBe(true);
      } finally {
        await again.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
