// Run: bun test packages/runtime/tests/fork-spend.test.ts --timeout 30000
//
// A fork child is a NEW run: its reported spend and its budgets count only the
// model calls it makes after the fork point (engine/durable-resume.ts
// forkStart). Defect (2026-12-02 Cortex fork audit): the checkpoint
// carried the origin's spend counters and its persisted run meter, and the
// kernel runner raises a restored run's meter up to the persisted one, so a
// child reported the origin's whole spend after one call and a token budget
// smaller than the origin's spend halted it.
//
// The iteration cap is a budget too: the child gets the forking agent's cap
// past the fork point (a fresh allowance), not what is left of the origin's
// cap and not an immediate max_iterations stop.
//
// Red-on-cut: make forkStart return `{ stateJson }` unchanged; all three pins fail.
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
  { toolCall: { name: "echo-tool", args: { input: "d" } } },
  { text: "FINAL ANSWER: done" },
];

const build = (dir: string, tokenLimit?: number) => {
  const b = ReactiveAgents.create()
    .withName("fork-spend")
    // A fresh build replays its scenario from the top: the budgeted child answers at once.
    .withTestScenario(tokenLimit !== undefined ? scenario.slice(-1) : scenario)
    .withTools({ tools: [{ definition: echoDef, handler: (a) => Effect.succeed(`echoed: ${a.input}`) }] })
    .withReasoning()
    .withMaxIterations(10)
    .withDurableRuns({ dir });
  return (tokenLimit !== undefined ? b.withBudget({ tokenLimit }) : b).build();
};

describe("fork child spend counts only its own model calls", () => {
  it("reported tokens are the child's calls, not the origin's carried iterations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-fork-spend-"));
    const agent = await build(dir);
    try {
      const origin = await agent.run("echo four times");
      const sourceRunId = (await agent.listRuns())[0]!.runId;
      const child = await agent.fork(sourceRunId, { at: 4 });
      const md = child.metadata;
      // The child made its own call(s): the total equals its own prompt + completion split.
      expect(md.tokensUsed).toBeGreaterThan(0);
      expect(md.inputTokens! + md.outputTokens!).toBe(md.tokensUsed);
      // And it is less than what the origin had already spent by iteration 4.
      expect(md.tokensUsed).toBeLessThan(origin.metadata.tokensUsed / 2);
    } finally {
      await agent.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("a token budget above the child's own spend but below the origin's does not halt the fork", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-fork-budget-"));
    try {
      const unbudgeted = await build(dir);
      let sourceRunId: string;
      let originTokens: number;
      try {
        originTokens = (await unbudgeted.run("echo four times")).metadata.tokensUsed;
        sourceRunId = (await unbudgeted.listRuns())[0]!.runId;
      } finally {
        await unbudgeted.dispose();
      }
      // Origin spent ~580 tokens; its iteration-4 checkpoint carries ~470. One child call is ~110.
      const limit = 300;
      expect(originTokens).toBeGreaterThan(limit);
      const budgeted = await build(dir, limit);
      try {
        const child = await budgeted.fork(sourceRunId, { at: 4 });
        expect(child.success).toBe(true);
        expect(child.error ?? "").not.toContain("budget_exceeded");
        expect(child.metadata.tokensUsed).toBeLessThan(limit);
      } finally {
        await budgeted.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});

describe("fork child iteration cap counts only its own iterations", () => {
  const capped = (dir: string, cap: number, script: typeof scenario) =>
    ReactiveAgents.create()
      .withName("fork-cap")
      .withTestScenario(script)
      .withTools({ tools: [{ definition: echoDef, handler: (a) => Effect.succeed(`echoed: ${a.input}`) }] })
      .withReasoning()
      .withMaxIterations(cap)
      .withDurableRuns({ dir })
      .build();

  it("a fork whose cap is below the restored iteration gets a fresh allowance and finishes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-fork-cap-"));
    try {
      // Origin: cap 5, spends iterations 0-4 on tool calls and answers on the last one.
      const origin = await capped(dir, 5, scenario);
      let sourceRunId: string;
      try {
        await origin.run("echo four times");
        sourceRunId = (await origin.listRuns())[0]!.runId;
      } finally {
        await origin.dispose();
      }
      // Child: cap 3, restored at iteration 4, needs two more iterations (a tool call, then the answer).
      const child = await capped(dir, 3, [
        { toolCall: { name: "echo-tool", args: { input: "e" } } },
        { text: "FINAL ANSWER: forked" },
      ]);
      try {
        const res = await child.fork(sourceRunId, { at: 4 });
        expect(res.terminatedBy).not.toBe("max_iterations");
        expect(res.success).toBe(true);
        expect(res.output).toContain("forked");
      } finally {
        await child.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
