import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { ReactiveAgents } from "../src/index.js";
import { runPreLoopDispatch } from "../src/engine/phases/agent-loop/setup/pre-loop-dispatch.js";
import {
  makeExecutionContext,
  makePhaseDeps,
  makeRuntimeConfig,
  makeTask,
} from "../src/testing/index.js";
import type { Phase } from "../src/engine/phase.js";

const makeNoopPhase = (name: Phase["name"]): Phase => ({
  name,
  skip: () => false,
  run: (ctx) => Effect.succeed(ctx),
});

const runPreLoop = (params: {
  readonly input: string;
  readonly requiredTools?: { readonly tools?: readonly string[]; readonly adaptive?: boolean; readonly maxRetries?: number };
  readonly adaptiveToolFiltering?: boolean;
}) => {
  const config = makeRuntimeConfig({
    agentId: "agent-explicit-required",
    enableGuardrails: false,
    enableCostTracking: false,
    requiredTools: params.requiredTools,
    adaptiveToolFiltering: params.adaptiveToolFiltering,
  });
  const task = makeTask({
    id: "t-explicit-required",
    agentId: config.agentId,
    input: params.input,
    metadata: { tags: [] },
  });
  const ctx = makeExecutionContext({
    taskId: task.id,
    agentId: config.agentId,
    sessionId: "s-explicit-required",
  });
  const deps = makePhaseDeps({ config, task });

  return Effect.runPromise(
    runPreLoopDispatch({
      ctx,
      task,
      config,
      deps,
      resolvedCalibration: undefined,
      obs: null,
      isNormal: false,
      guardrail: makeNoopPhase("guardrail"),
      costRoute: makeNoopPhase("cost-route"),
      strategySelect: makeNoopPhase("strategy-select"),
    }),
  );
};

describe("explicit requiredTools without pre-loop classifier", () => {
  it("passes explicit config.requiredTools.tools directly through runPreLoopDispatch", async () => {
    const result = await runPreLoop({
      input: "Do some work",
      requiredTools: { tools: ["web-search", "file-write"] },
    });

    expect(result.effectiveRequiredTools).toEqual(["web-search", "file-write"]);
    expect(result.effectiveRequiredToolQuantities).toBeUndefined();
    expect(result.classifiedRelevantTools).toBeUndefined();
  });

  it("never infers phantom required tools from free-form prose even when adaptive: true", async () => {
    const result = await runPreLoop({
      input: "Please use web-search and file-write and code-execute to finish this task.",
      requiredTools: { adaptive: true },
      adaptiveToolFiltering: true,
    });

    expect(result.effectiveRequiredTools).toBeUndefined();
    expect(result.effectiveRequiredToolQuantities).toBeUndefined();
    expect(result.classifiedRelevantTools).toBeUndefined();
  });

  it("enforces explicit withRequiredTools({ tools: [...] }) end-to-end when the tool is not called", async () => {
    const agent = await ReactiveAgents.create()
      .withName("explicit-required-enforced")
      .withProvider("test")
      .withTestScenario([{ text: "FINAL ANSWER: I skipped the tool." }])
      .withTools({
        tools: [
          {
            definition: {
              name: "must-call-tool",
              description: "A required tool",
              parameters: [],
              riskLevel: "low",
              timeoutMs: 5000,
              requiresApproval: false,
              source: "function",
            },
            handler: () => Effect.succeed("tool-ran"),
          },
        ],
      })
      .withRequiredTools({ tools: ["must-call-tool"], maxRetries: 1 })
      .withReasoning({ defaultStrategy: "reactive", maxIterations: 3 })
      .build();

    try {
      const result = await agent.run("Answer directly without calling any tool.");
      expect(result.success).toBe(false);
    } finally {
      await agent.dispose();
    }
  });

  it("allows free-form prose mentioning tool names to complete without phantom required-tool enforcement", async () => {
    const agent = await ReactiveAgents.create()
      .withName("no-phantom-required-tools")
      .withProvider("test")
      .withTestScenario([{ text: "FINAL ANSWER: Answered directly from reasoning." }])
      .withTools({
        tools: [
          {
            definition: {
              name: "lookup-note",
              description: "Look up a note",
              parameters: [],
              riskLevel: "low",
              timeoutMs: 5000,
              requiresApproval: false,
              source: "function",
            },
            handler: () => Effect.succeed("note-body"),
          },
        ],
      })
      .withRequiredTools({ adaptive: true })
      .withReasoning({ defaultStrategy: "reactive", maxIterations: 3 })
      .build();

    try {
      const result = await agent.run("You could use lookup-note if needed, or just answer directly.");
      expect({
        success: result.success,
        output: result.output,
        terminatedBy: result.terminatedBy,
        error: result.error,
      }).toEqual({
        success: true,
        output: "Answered directly from reasoning.",
        terminatedBy: "final_answer",
        error: undefined,
      });
    } finally {
      await agent.dispose();
    }
  });
});
