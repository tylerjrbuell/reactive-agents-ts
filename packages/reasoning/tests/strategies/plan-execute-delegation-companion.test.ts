// Run: bun run repo test packages/reasoning/tests/strategies/plan-execute-delegation-companion.test.ts
//
// A composite plan step scoped to `toolHints: ["spawn-agent"]` still offers
// `manage-agents` to its sub-kernel (the spawn tool tells the model to call it
// to await a background child). Without a spawn hint it does not.
//
// RED-ON-CUT: drop the `delegationCompanion(...)` spread in
// strategies/plan-execute/step-executor.ts -> the first cell fails.
import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { TestLLMService, LLMService } from "@reactive-agents/llm-provider";
import { ToolService, createToolsLayer } from "@reactive-agents/tools";
import { executePlanExecute } from "../../src/strategies/plan-execute.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";

const toolDef = (name: string, description: string) => ({
  name,
  description,
  parameters: [{ name: "input", type: "string" as const, description: "input", required: false }],
  riskLevel: "low" as const,
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function" as const,
});

const runWithHint = async (hint: string): Promise<string[]> => {
  const plan = JSON.stringify({
    steps: [{ title: "Do work", instruction: "do-the-work", type: "composite", toolHints: [hint] }],
  });
  const requests: string[] = [];
  const base = TestLLMService([
    { match: "planning agent", text: plan },
    { match: "GOAL:", text: "SATISFIED: done." },
    { text: "Final answer." },
  ]);
  const llm = Layer.succeed(LLMService, LLMService.of({
    ...base,
    complete: (req: Parameters<typeof base.complete>[0]) => {
      requests.push(JSON.stringify(req));
      return base.complete(req);
    },
    stream: (req: Parameters<typeof base.stream>[0]) => {
      requests.push(JSON.stringify(req));
      return base.stream(req);
    },
  }));
  const program = Effect.gen(function* () {
    const tools = yield* ToolService;
    for (const [n, d] of [["spawn-agent", "Delegate a sub-task"], ["manage-agents", "Await sub-agents"], ["web-search", "Search the web"]] as const) {
      yield* tools.register(toolDef(n, d), () => Effect.succeed("ok"));
    }
    return yield* executePlanExecute({
      taskDescription: "Do the work",
      taskType: "general",
      memoryContext: "",
      availableTools: ["spawn-agent", "manage-agents", "web-search"],
      availableToolSchemas: [
        { name: "spawn-agent", description: "Delegate a sub-task", parameters: [] },
        { name: "manage-agents", description: "Await sub-agents", parameters: [] },
        { name: "web-search", description: "Search the web", parameters: [] },
      ],
      config: defaultReasoningConfig,
    });
  });
  await Effect.runPromise(provideTestEnvelope(program.pipe(Effect.provide(Layer.merge(llm, createToolsLayer())))));
  // Requests that belong to the composite step's kernel pass.
  return requests.filter((r) => r.includes("do-the-work"));
};

describe("plan-execute composite step keeps the delegation companion", () => {
  it("toolHints [spawn-agent] -> the step's kernel pass offers manage-agents", async () => {
    const reqs = await runWithHint("spawn-agent");
    expect(reqs.length).toBeGreaterThan(0);
    expect(reqs.some((r) => r.includes("manage-agents"))).toBe(true);
  }, 30_000);

  it("toolHints [web-search] -> manage-agents is not offered", async () => {
    const reqs = await runWithHint("web-search");
    expect(reqs.length).toBeGreaterThan(0);
    expect(reqs.some((r) => r.includes("manage-agents"))).toBe(false);
  }, 30_000);
});
