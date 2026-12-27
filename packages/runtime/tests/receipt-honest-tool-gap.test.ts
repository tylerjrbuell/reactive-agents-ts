// Run: bun run repo test packages/runtime/tests/receipt-honest-tool-gap.test.ts
//
// GH #648: End-to-end verification that an honest answer reporting a failed or
// empty tool result carries `receipt.reportsToolGap === true` (and is not
// flagged by `answerFlagOf`), whereas an invented answer after the exact same
// failed or empty tool call leaves `reportsToolGap` absent and stays flagged.
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { ToolExecutionError } from "@reactive-agents/tools";
import { ReactiveAgentBuilder } from "../src/builder.js";

const toolDef = (name: string) => ({
  name,
  description: `Run ${name}.`,
  parameters: [],
  riskLevel: "low" as const,
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function" as const,
});

async function runScenario(opts: {
  readonly toolName: string;
  readonly toolMode: "fail" | "empty";
  readonly task: string;
  readonly answer: string;
}) {
  const agent = await new ReactiveAgentBuilder()
    .withName("honest-tool-gap-test")
    .withProvider("test")
    .withTestScenario([
      { toolCall: { name: opts.toolName, args: {} } },
      { text: opts.answer },
    ])
    .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
    .withRequiredTools({ adaptive: false })
    .withMaxIterations(5)
    .withTools({
      tools: [
        {
          definition: toolDef(opts.toolName),
          handler: () =>
            opts.toolMode === "fail"
              ? Effect.fail(
                  new ToolExecutionError({
                    message: "File read failed: ENOENT: no such file or directory: config.yaml",
                    toolName: opts.toolName,
                  }),
                )
              : Effect.succeed(""),
        },
      ],
    })
    .build();
  try {
    return await agent.run(opts.task);
  } finally {
    await agent.dispose();
  }
}

describe("GH #648: receipt reportsToolGap end-to-end", () => {
  it("marks reportsToolGap: true when the model honestly reports a failed tool call", async () => {
    const result = await runScenario({
      toolName: "read-config",
      toolMode: "fail",
      task: "Read config.yaml and tell me the database host.",
      answer: "The file config.yaml could not be read because it does not exist (ENOENT).",
    });
    expect(result.receipt?.verdict).toBe("partially-grounded");
    expect(result.receipt?.reportsToolGap).toBe(true);
  }, 30_000);

  it("leaves reportsToolGap absent when the model invents a value after a failed tool call", async () => {
    const result = await runScenario({
      toolName: "read-config",
      toolMode: "fail",
      task: "Read config.yaml and tell me the database host.",
      answer: "The database host is db.prod.internal on port 5432.",
    });
    expect(result.receipt?.verdict).toBe("partially-grounded");
    expect(result.receipt?.reportsToolGap).toBeUndefined();
  }, 30_000);

  it("marks reportsToolGap: true when the model honestly reports an empty tool result", async () => {
    const result = await runScenario({
      toolName: "order-status",
      toolMode: "empty",
      task: "What is the status of order 1042?",
      answer: "The order-status tool returned no result for order 1042, so I cannot confirm its status.",
    });
    expect(result.receipt?.verdict).toBe("partially-grounded");
    expect(result.receipt?.reportsToolGap).toBe(true);
  }, 30_000);

  it("leaves reportsToolGap absent when the model invents a value after an empty tool result", async () => {
    const result = await runScenario({
      toolName: "order-status",
      toolMode: "empty",
      task: "What is the status of order 1042?",
      answer: "Order 1042 shipped on Tuesday and arrives on Friday.",
    });
    expect(result.receipt?.verdict).toBe("partially-grounded");
    expect(result.receipt?.reportsToolGap).toBeUndefined();
  }, 30_000);
});
