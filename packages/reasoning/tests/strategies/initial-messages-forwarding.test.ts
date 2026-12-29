// Run: bun test packages/reasoning/tests/strategies/initial-messages-forwarding.test.ts --timeout 20000
//
// Path C wave 2c: chat history rides the structured `initialMessages` seed, not
// the flattened task text. plan-execute, tree-of-thought and adaptive must
// forward it, or a follow-up turn reaches the model without its prior turns.
// The seed is production-shaped: prior user and assistant turns marked
// `sessionTurn` (assembly/session-projector.ts), then the current task as the
// trailing user message.
//
// RED-ON-CUT: drop `initialMessages` from the two buildKernelInput calls in
// tree-of-thought.ts, or the `withPriorTurns` wrap in plan-execute.ts, and the
// matching cells fail.
import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { LLMService, TestLLMService, type TestTurn } from "@reactive-agents/llm-provider";
import { executePlanExecute } from "../../src/strategies/plan-execute.js";
import { executeTreeOfThought } from "../../src/strategies/tree-of-thought.js";
import { executeReflexion } from "../../src/strategies/reflexion.js";
import { executeCodeAction } from "../../src/strategies/code-action.js";
import { executeAdaptive } from "../../src/strategies/adaptive.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import type { KernelMessage } from "../../src/kernel/state/kernel-message.js";
import { priorTurnsText, withPriorTurns } from "../../src/strategies/planning/prior-turns.js";

const PRIOR_USER = "PRIOR-USER-TURN-ALPHA: my account id is acct-7731";
const PRIOR_ASSISTANT = "PRIOR-ASSISTANT-TURN-BETA: noted, acct-7731 on file";
const MARKERS = ["PRIOR-USER-TURN-ALPHA", "PRIOR-ASSISTANT-TURN-BETA"] as const;

const withHistory = (task: string): readonly KernelMessage[] => [
  { role: "user", content: PRIOR_USER, sessionTurn: true },
  { role: "assistant", content: PRIOR_ASSISTANT, sessionTurn: true },
  { role: "user", content: task },
];

/** TestLLMService wrapped to record the whole request (system prompt and messages) of every call, in order. */
const capturingLayer = (seen: string[], scenario: TestTurn[]): Layer.Layer<LLMService> => {
  const base = TestLLMService(scenario);
  const record = (request: { readonly systemPrompt?: string; readonly messages: readonly unknown[] }) => {
    seen.push(JSON.stringify({ system: request.systemPrompt ?? "", messages: request.messages }));
  };
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: (request) => {
        record(request);
        return base.complete(request);
      },
      stream: (request) => {
        record(request);
        return base.stream(request);
      },
      completeStructured: (request) => {
        record(request);
        return base.completeStructured(request);
      },
    }),
  );
};

const ANSWER: TestTurn[] = [{ text: "FINAL ANSWER: done." }];
const HEAVY_TASK = "Build a deployment pipeline step by step with logging and rollback and monitoring across stages";
const TRIVIAL_TASK = "What is the capital of France?";

const base = (taskDescription: string) => ({
  taskDescription,
  taskType: "query",
  memoryContext: "",
  availableTools: [] as string[],
  config: defaultReasoningConfig,
});

const run = async (
  seen: string[],
  program: Effect.Effect<unknown, unknown, LLMService | import("../../src/kernel/envelope/run-envelope.js").RunEnvelope>,
  scenario: TestTurn[] = ANSWER,
) => {
  await Effect.runPromise(
    provideTestEnvelope(program.pipe(Effect.provide(capturingLayer(seen, scenario)))).pipe(Effect.either),
  );
};

const expectHistoryIn = (request: string | undefined) => {
  expect(request).toBeDefined();
  for (const m of MARKERS) expect(request).toContain(m);
};

describe("prior turns text (planner seam)", () => {
  it("drops the trailing current-task turn and tool results; absent or task-only seed leaves the prompt unchanged", () => {
    expect(priorTurnsText(withHistory("current task"))).toBe(`User: ${PRIOR_USER}\nAssistant: ${PRIOR_ASSISTANT}`);
    expect(priorTurnsText([{ role: "user", content: "current task" }])).toBe("");
    expect(priorTurnsText(undefined)).toBe("");
    expect(priorTurnsText([{ role: "tool_result", toolCallId: "1", toolName: "t", content: "x" }, { role: "user", content: "q" }])).toBe("");
    expect(withPriorTurns("PERSONA", undefined)).toBe("PERSONA");
    expect(withPriorTurns("PERSONA", [{ role: "user", content: "current task" }])).toBe("PERSONA");
    expect(withPriorTurns("PERSONA", withHistory("current task"))).toContain(PRIOR_ASSISTANT);
  });
});

describe("plan-execute forwards initialMessages to its first model request (the planner)", () => {
  it("prior turns appear in the first request", async () => {
    const seen: string[] = [];
    await run(seen, executePlanExecute({ ...base(HEAVY_TASK), initialMessages: withHistory(HEAVY_TASK) }));
    expectHistoryIn(seen[0]);
  }, 20000);

  it("control: a task-only seed gives the same first request as no seed", async () => {
    const withSeed: string[] = [];
    const without: string[] = [];
    await run(withSeed, executePlanExecute({ ...base(HEAVY_TASK), initialMessages: [{ role: "user", content: HEAVY_TASK }] }));
    await run(without, executePlanExecute(base(HEAVY_TASK)));
    expect(withSeed.length).toBeGreaterThan(0);
    expect(withSeed[0]).toBe(without[0]);
    expect(withSeed[0]).not.toContain(MARKERS[0]);
  }, 20000);
});

describe("tree-of-thought forwards initialMessages to its kernel passes", () => {
  it("trivial task (BFS skipped): prior turns appear in the first request", async () => {
    const seen: string[] = [];
    await run(seen, executeTreeOfThought({ ...base(TRIVIAL_TASK), initialMessages: withHistory(TRIVIAL_TASK) }));
    expectHistoryIn(seen[0]);
  }, 20000);

  it("explored task: the Phase 2 execute pass carries the prior turns", async () => {
    const seen: string[] = [];
    await run(seen, executeTreeOfThought({ ...base(HEAVY_TASK), initialMessages: withHistory(HEAVY_TASK) }));
    expectHistoryIn(seen[seen.length - 1]);
  }, 20000);

  it("control: no seed leaves every request free of the markers", async () => {
    const seen: string[] = [];
    await run(seen, executeTreeOfThought(base(TRIVIAL_TASK)));
    expect(seen.length).toBeGreaterThan(0);
    for (const r of seen) expect(r).not.toContain(MARKERS[0]);
  }, 20000);
});

describe("reflexion forwards initialMessages to its generate pass", () => {
  it("prior turns appear in the first request; no seed leaves it free of them", async () => {
    const seen: string[] = [];
    await run(seen, executeReflexion({ ...base(HEAVY_TASK), initialMessages: withHistory(HEAVY_TASK) }));
    expectHistoryIn(seen[0]);
    const bare: string[] = [];
    await run(bare, executeReflexion(base(HEAVY_TASK)));
    expect(bare[0]).not.toContain(MARKERS[0]);
  }, 20000);
});

describe("code-action consumes initialMessages in its plan call", () => {
  it("prior turns appear as structured chat messages in the first request; no seed adds none", async () => {
    const seen: string[] = [];
    await run(seen, executeCodeAction({ ...base(HEAVY_TASK), initialMessages: withHistory(HEAVY_TASK) }));
    expectHistoryIn(seen[0]);
    expect(JSON.parse(seen[0]!).messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "user"]);
    const bare: string[] = [];
    await run(bare, executeCodeAction(base(HEAVY_TASK)));
    expect(bare[0]).not.toContain(MARKERS[0]);
  }, 20000);
});

describe("plan-execute seeds each composite step kernel with the prior turns", () => {
  const PLAN = { steps: [{ title: "Step A", instruction: "Summarize the ALPHA findings.", type: "composite" }] };
  it("the step kernel request carries the prior turns and the step's own task; no seed adds none", async () => {
    const seen: string[] = [];
    await run(seen, executePlanExecute({ ...base(HEAVY_TASK), initialMessages: withHistory(HEAVY_TASK) } as never),
      [{ json: PLAN }, { text: "FINAL ANSWER: ok" }]);
    const step = seen.find((r) => r.includes("ALPHA findings") && !r.includes("planning agent"));
    expectHistoryIn(step);
    const bare: string[] = [];
    await run(bare, executePlanExecute(base(HEAVY_TASK) as never), [{ json: PLAN }, { text: "FINAL ANSWER: ok" }]);
    expect(bare.find((r) => r.includes("ALPHA findings") && !r.includes("planning agent"))).toBeDefined();
    for (const r of bare) expect(r).not.toContain(MARKERS[0]);
  }, 20000);
});

describe("adaptive forwards initialMessages to the delegated sub-strategy", () => {
  it("local tier delegates to reactive: prior turns appear in the first request", async () => {
    const seen: string[] = [];
    await run(seen, executeAdaptive({ ...base(HEAVY_TASK), contextProfile: { tier: "local" }, initialMessages: withHistory(HEAVY_TASK) }));
    expectHistoryIn(seen[0]);
  }, 20000);

  it("plan-only routes to plan-execute: prior turns appear in the planner request, with no reactive pass", async () => {
    const seen: string[] = [];
    await run(seen, executeAdaptive({ ...base(HEAVY_TASK), planOnly: true, initialMessages: withHistory(HEAVY_TASK) }));
    expectHistoryIn(seen.find((r) => r.includes(MARKERS[0])));
    for (const r of seen) expect(r).not.toContain("Think step by step");
  }, 20000);
});
