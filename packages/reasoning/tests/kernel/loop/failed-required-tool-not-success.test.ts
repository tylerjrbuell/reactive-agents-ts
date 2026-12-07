// Run: bun test packages/reasoning/tests/kernel/loop/failed-required-tool-not-success.test.ts --timeout 20000
//
// GH #301: the run's only required step (a spawn-agent delegation) failed and the
// model's final answer says so, yet the run ended success with verifierVerdict
// "pass". Root cause: the delegation tool call itself COMPLETED (the tool service
// reports success) and carried the child's own `success: false` inside its
// result payload; the kernel booked the call as a success, so the required-tool
// requirement read satisfied. Drives the REAL kernel (reactKernel via runKernel)
// with a scripted test provider and a tool layer that mirrors that shape.
import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { TestLLMService, LLMService } from "@reactive-agents/llm-provider";
import { mockToolServiceLayer } from "../../../src/testing/tool-service-mock.js";
import { runKernel } from "../../../src/kernel/loop/runner.js";
import { reactKernel } from "../../../src/kernel/loop/react-kernel.js";

const TOOL = "spawn-agent";
const SCHEMA = {
  name: TOOL,
  description: "delegate a sub-task to a sub-agent",
  parameters: [{ name: "task", type: "string", description: "task", required: true }],
};

/** A delegation call that ran, whose child run failed: the `SubAgentResult` shape the tools boundary returns. */
const childResult = (success: boolean) => ({
  subAgentName: "helper",
  success,
  summary: success ? "391" : "provider error: model unavailable",
  tokensUsed: 0,
});

const toolsReturning = (success: boolean) =>
  mockToolServiceLayer({
    execute: () => Effect.succeed({ success: true, result: childResult(success) }),
    getTool: () => Effect.succeed(SCHEMA),
    listTools: () => Effect.succeed([SCHEMA]),
  });

async function drive(childSucceeds: boolean, answer: string) {
  const llm = Layer.succeed(
    LLMService,
    LLMService.of(TestLLMService([{ toolCall: { name: TOOL, args: { task: "17*23" } } }, { text: answer }] as never)),
  );
  return Effect.runPromise(
    runKernel(
      reactKernel,
      {
        task: "You must use the spawn-agent tool exactly once: delegate 17*23. Then report the sub-agent's answer.",
        requiredTools: [TOOL],
        availableToolSchemas: [SCHEMA],
        allToolSchemas: [SCHEMA],
      } as never,
      { maxIterations: 6, strategy: "react", kernelType: "react" } as never,
    ).pipe(Effect.provide(Layer.merge(llm, toolsReturning(childSucceeds)))),
  );
}

describe("a delegation whose child failed is not a satisfied required tool (GH #301)", () => {
  it("failed child + an answer admitting it: the required tool is unmet and the run is not a verified success", async () => {
    const state = await drive(false, "I cannot report the sub-agent's answer because the sub-agent failed.");
    expect(state.evidence.successfulCounts[TOOL] ?? 0).toBe(0);
    expect(state.evidence.permanentlyFailed).toContain(TOOL);
    const accepted = state.meta.deliverableDecision?.accepted;
    expect(state.meta.terminatedBy === "abstained" || state.status === "failed" || accepted === false).toBe(true);
  });

  it("control: a child that succeeded still satisfies the required tool", async () => {
    const state = await drive(true, "The sub-agent answered 391.");
    expect(state.evidence.successfulCounts[TOOL]).toBe(1);
    expect(state.status).toBe("done");
    expect(state.meta.terminatedBy).not.toBe("abstained");
  });
});
