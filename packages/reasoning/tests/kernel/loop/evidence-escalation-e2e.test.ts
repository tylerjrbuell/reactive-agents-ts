// Run: bun test packages/reasoning/tests/kernel/loop/evidence-escalation-e2e.test.ts
//
// END-TO-END coverage for the deterministic remedy layer's Evidence Escalation
// path (FM-17 layers 1-3). Every OTHER test for these layers hand-injects a
// `RunAssessment` / `requirementProgress` fixture at a fixed iteration, which is
// exactly why the ledger-stamp PHASE mismatch (C1) survived 9 commits and 6
// reviews: no test ever drove the real loop across enough iterations for the
// mint site's stamp and the assess() read site's `currentIter` to disagree.
//
// This test drives the REAL kernel (`reactKernel` via `runKernel`) with a
// scripted test provider and a real ToolService whose result is far too large to
// render under the base budget, then reads the ACTUAL rendered `tool_result`
// content the model received on each turn — the observable, not a computed
// intermediate.
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { Effect, Layer } from "effect";
import { LLMService, TestLLMService } from "@reactive-agents/llm-provider";
import type { LLMMessage } from "@reactive-agents/llm-provider";
import { mockToolServiceLayer } from "../../../src/testing/tool-service-mock.js";
import { runKernel } from "../../../src/kernel/loop/runner.js";
import { reactKernel } from "../../../src/kernel/loop/react-kernel.js";
import { compileRunContract } from "../../../src/kernel/contract/run-contract.js";
import { resolveHarnessConfig } from "../../../src/harness-config.js";

const TASK = "Find and list all three episode names for season 1.";
const TOOL = "web-search";

/** Far larger than mid-tier's default per-result budget (6000 chars), so it MUST truncate. */
const BIG_RESULT = Array.from(
  { length: 120 },
  (_, i) => `Episode candidate ${i}: a long descriptive sentence about season 1 material.`,
).join("\n");

const TOOL_SCHEMA = {
  name: TOOL,
  description: "search the web",
  parameters: [{ name: "query", type: "string", description: "query", required: true }],
};

function toolLayer() {
  return mockToolServiceLayer({
    execute: () => Effect.succeed({ success: true, result: BIG_RESULT }),
    getTool: (name: string) =>
      Effect.succeed({
        name,
        description: "search the web",
        parameters: [{ name: "query", type: "string", required: true }],
      }),
    listTools: () => Effect.succeed([TOOL_SCHEMA]),
  });
}

/**
 * Wrap the deterministic test provider so every AGENT turn's rendered messages
 * are captured. This is what makes the assertion observable-level: we read the
 * literal `tool_result` text the model was handed, per iteration.
 */
function recordingLLM(scenario: Parameters<typeof TestLLMService>[0]) {
  const turns: (readonly LLMMessage[])[] = [];
  const base = TestLLMService(scenario);
  const record = (req: { messages: readonly LLMMessage[]; purpose?: string }) => {
    if (req.purpose === undefined || req.purpose === "think") turns.push(req.messages);
  };
  const layer = Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: (req) => {
        record(req as never);
        return base.complete(req);
      },
      stream: (req) => {
        record(req as never);
        return base.stream(req);
      },
    }),
  );
  return { layer, turns };
}

/** The rendered tool_result payloads the model saw on one turn. */
function toolResultChars(messages: readonly LLMMessage[]): number[] {
  return messages
    .filter((m) => m.role === "tool_result" || m.role === "tool")
    .map((m) => (typeof m.content === "string" ? m.content.length : 0));
}

const SCENARIO = [
  { toolCall: { name: TOOL, args: { query: "season 1 episode list" } } },
  { toolCall: { name: TOOL, args: { query: "season 1 episode names official" } } },
  { toolCall: { name: TOOL, args: { query: "season 1 episode titles wiki" } } },
  { toolCall: { name: TOOL, args: { query: "season 1 episode guide" } } },
  { toolCall: { name: TOOL, args: { query: "season 1 all episodes" } } },
  { toolCall: { name: TOOL, args: { query: "season 1 episode roster" } } },
];

const INPUT = {
  task: TASK,
  availableToolSchemas: [TOOL_SCHEMA],
  allToolSchemas: [TOOL_SCHEMA],
};

async function driveRun() {
  const { layer, turns } = recordingLLM(SCENARIO as never);
  const state = await Effect.runPromise(
    runKernel(
      reactKernel,
      { ...INPUT, harness: resolveHarnessConfig({ observationMasking: { enabled: false } }) } as never,
      {
      maxIterations: 6,
      strategy: "react",
      kernelType: "react",
    } as never).pipe(Effect.provide(Layer.merge(layer, toolLayer()))),
  );
  return { state, turns };
}

describe("Evidence Escalation — real loop (FM-17 layers 1-3)", () => {
  // Escalation widens a ref the per-result cap cut. With window headroom an
  // older result renders whole and nothing is cut (result-headroom.ts), so the
  // cap is pinned at the mid-tier value (1200, the explicit override path) to
  // keep the base-budget cut this test drives.
  let prevBudget: string | undefined;
  beforeAll(() => {
    prevBudget = process.env.RA_TOOL_RESULT_BUDGET_CHARS;
    process.env.RA_TOOL_RESULT_BUDGET_CHARS = "1200";
  });
  afterAll(() => {
    if (prevBudget === undefined) delete process.env.RA_TOOL_RESULT_BUDGET_CHARS;
    else process.env.RA_TOOL_RESULT_BUDGET_CHARS = prevBudget;
  });

  it("PRECONDITION: the task compiles an enumeration-hinted answer requirement", () => {
    const contract = compileRunContract(TASK);
    const answer = contract.requirements.find((r) => r.id === "answer");
    expect(answer?.spec.enumeration).toBeDefined();
  });

  it("PRECONDITION: the run really iterates and really truncates", async () => {
    const { state, turns } = await driveRun();
    // A 1-iteration run, or a run whose oversized result never clipped, would
    // make every assertion below vacuous.
    expect(turns.length).toBeGreaterThanOrEqual(4);
    const truncationFacts = (state.ledger ?? []).filter((e) => e.kind === "result-truncated");
    expect(truncationFacts.length).toBeGreaterThanOrEqual(2);
  }, 30000);

  it("KV-prefix stability: historical tool_result render budget stays constant across iterations (no mid-history rewrite)", async () => {
    const { turns } = await driveRun();
    const oldest = turns.map(toolResultChars).filter((r) => r.length >= 2).map((r) => r[0]!);
    expect(oldest.length).toBeGreaterThanOrEqual(2);
    const first = oldest[0]!;
    for (const len of oldest) {
      expect(len).toBe(first);
    }
  }, 30000);
});
