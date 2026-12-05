// Run: bun test packages/runtime/tests/seam-iteration-count-across-resume.test.ts --timeout 30000
//
// The iteration count a run reports equals the count its cap spent, across
// approval resumes. The kernel's exit gate bounds a run by
// `max(iteration, llmCalls)`; a pass that pauses at an approval gate adds a model
// call without advancing `iteration`, so the count read from `iteration` alone sat
// below the cap (Cortex chat: "ran out of iteration budget" at "6 iterations" of
// 10). `engine/run-kernel-turns.ts` now raises a resumed pass to its model-call
// count. Reverting `{ resumed: ... }` at the primary-pass site in
// `reasoning-think.ts` turns both tests red.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { ReactiveAgentBuilder } from "../src/builder.js";
import { passKernelTurns } from "../src/engine/run-kernel-turns.js";

const MAX_ITERATIONS = 5;

const riskyToolDef = {
  name: "risky-tool",
  description: "A tool that requires approval",
  parameters: [{ name: "input", type: "string" as const, description: "Input", required: true }],
  riskLevel: "low" as const,
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function" as const,
};

describe("seam: iteration count across approval resumes", () => {
  test("a resumed pass counts its model calls; a plain pass keeps the kernel count", () => {
    const pass = { metadata: { kernelIterations: 0, llmCalls: 4 } };
    expect(passKernelTurns(pass)).toBe(0);
    expect(passKernelTurns(pass, { resumed: true })).toBe(4);
    expect(passKernelTurns({ metadata: { kernelIterations: 6, llmCalls: 4 } }, { resumed: true })).toBe(6);
    expect(passKernelTurns({}, { resumed: true })).toBe(1);
    // A pass paused at a gate counts the call its iteration has not yet counted.
    expect(passKernelTurns({ metadata: { kernelIterations: 0, llmCalls: 1, awaitingApprovalFor: {} } })).toBe(1);
  });

  test("a pass whose last tool batch was dropped counts that final model call", () => {
    const droppedStep = { metadata: { intervention: { actor: "pending-batch" } } };
    // 10 model calls, kernel iteration 9: the 10th think's batch never ran.
    expect(passKernelTurns({ steps: [droppedStep], metadata: { kernelIterations: 9, llmCalls: 10 } })).toBe(10);
    // Without the dropped-batch marker the kernel count stands.
    expect(passKernelTurns({ steps: [{}], metadata: { kernelIterations: 9, llmCalls: 10 } })).toBe(9);
  });

  test("a dropped batch adds exactly one call; non-iteration calls (classifier) are not counted", () => {
    const droppedStep = { metadata: { intervention: { actor: "pending-batch" } } };
    // 3 iterations + 1 classifier call + 1 dropped think = 5 calls; count is base + 1.
    expect(passKernelTurns({ steps: [droppedStep], metadata: { kernelIterations: 3, llmCalls: 5 } })).toBe(4);
  });

  test("a run paused twice then capped reports the iterations its cap counted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-iter-count-"));
    try {
      const agent = await new ReactiveAgentBuilder()
        .withName("iter-count")
        .withProvider("test")
        .withSystemPrompt("You are precise.")
        .withTestScenario([{ toolCall: { name: "risky-tool", args: { input: "go" } } }])
        .withTools({ tools: [{ definition: riskyToolDef, handler: () => Effect.succeed("ran") }] })
        .withReasoning()
        .withRequiredTools({ adaptive: false })
        .withMaxIterations(MAX_ITERATIONS)
        .withDurableRuns({ dir })
        .withApprovalPolicy({ tools: ["risky-tool"], mode: "detach" })
        .build();
      try {
        let result = await agent.run("compute the answer");
        const shown: number[] = [];
        let legs = 1;
        while (result.status === "awaiting-approval" && result.pendingApproval && legs <= 10) {
          shown.push(Number((result.metadata as { iterations?: number }).iterations));
          result = await agent.denyRun(result.pendingApproval.runId, "no");
          legs += 1;
        }
        // The cap ended the run after MAX_ITERATIONS think passes (one per leg).
        expect(legs).toBe(MAX_ITERATIONS);
        // Each paused leg shows the model calls spent so far: 1, 2, ... never fewer.
        expect(shown).toEqual(Array.from({ length: MAX_ITERATIONS - 1 }, (_, i) => i + 1));
        // The budget stop reports the count it stopped at: the cap itself.
        expect(result.terminatedBy).toBe("max_iterations");
        expect((result.metadata as { iterations?: number }).iterations).toBe(MAX_ITERATIONS);
      } finally {
        await agent.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
