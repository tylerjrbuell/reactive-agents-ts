// Run: bun run repo test packages/reasoning/tests/kernel/exit-gate-finished-work.test.ts
//
// The exit gate never holds finished work (spike S2 rw-7 row + mechanism audit
// cleanup item 1, wiki/Research/Harness-Reports/2026-12-02-*.md).
// gemma4:e4b solved rw-7 6 of 6 times and every run ended `failure`: the task
// asks for `bun test`, the surface has no shell, `code-execute` refused the
// shell input ("Nothing was executed"), open work counted that call as owed,
// and the gate vetoed the finished answer 2-5 times with no tool call between.
//
//   1. A call that never ran is never owed work (`observationResult.notExecuted`,
//      set at the one execution boundary: the tool's own "nothing ran" payload,
//      a tool not on the surface, a pre-execution refusal; read by
//      loop/open-work.ts). A failed call that ran stays owed.
//   2. The model-answer veto is bounded (loop/model-answer-bound.ts): after 2
//      denials with no tool call between, the gate stops refusing. The draft
//      ships as a partial with the `Unfinished:` list, never as success, and
//      an `exit_gate_model_bound` guard event records the release.
//
// RED-ON-CUT (2026-12-02, each shown then restored):
//   - open-work.ts `if (r.notExecuted === true) return;` cut: the unit pin and
//     the scripted rw-7 run fail (the code-execute item comes back; the run
//     ends partial after the vetoes).
//   - tool-execution.ts `payloadSaysNothingRan` forced false: the scripted
//     rw-7 run fails (the boundary no longer marks the refusal).
//   - exit-gate.ts `modelDenialsSpent: modelBound` set to false: the bound
//     unit pin fails (deny every time).
//   - exit-gate.ts answer-shape scope `(gap === undefined || ...)` forced
//     true: the next-step announcement pin fails (released as a handoff).
//   The failed-write pins (unit + scripted) are the other direction: they
//   stay green under every cut and fail if the never-ran rule widens to
//   calls that ran.
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBus, EventBusLive, modelSynthesisDeliverable } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { ToolService, ToolExecutionError, createToolsLayer } from "@reactive-agents/tools";
import { executeReactive } from "../../src/strategies/reactive.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { blockingWork, openWork } from "../../src/kernel/loop/open-work.js";
import { proposeExit } from "../../src/kernel/loop/exit-gate.js";
import {
  MODEL_ANSWER_BOUND_GUARD,
  MODEL_ANSWER_DENIALS_BEFORE_RELEASE,
  modelDenialsSinceLastToolCall,
} from "../../src/kernel/loop/model-answer-bound.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { KernelInput, KernelState } from "../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../src/types/index.js";

type Schema = NonNullable<KernelInput["availableToolSchemas"]>[number];

const write = (name: string, description: string): Schema => ({
  name,
  description,
  parameters: [{ name: "path", type: "string", description: "path", required: false }],
  mutatesExternalState: true,
  effect: "write",
});

const CODE = write("code-execute", "run JavaScript/TypeScript or Python code");
const FILE_WRITE = write("file-write", "write a file");

const TASK = "Fix the bugs in src/a.ts and src/b.ts in place, then run `bun test` until it passes.";
const ANSWER =
  "I fixed both bugs in place: src/a.ts now checks the length with >= 10 instead of > 10, and src/b.ts awaits each step in order.";

/** gemma4:e4b run 01M8TVDV95XZ11ZTV408VZZTTP's code-execute refusal, shortened. */
const SHELL_REFUSAL = {
  executed: false,
  shellCommand: true,
  error: '"bun test" is a shell command, not JavaScript/TypeScript. code-execute does not run shell commands. Nothing was executed.',
};

type Call = { readonly tool: string; readonly args: Record<string, unknown>; readonly result: string; readonly ok?: boolean; readonly notExecuted?: boolean };

function iterations(batches: readonly (readonly Call[])[]): ReasoningStep[] {
  const steps: ReasoningStep[] = [];
  let n = 0;
  for (const batch of batches) {
    steps.push(makeStep("thought", "next"));
    const ids = batch.map(() => `c${++n}`);
    batch.forEach((c, i) => steps.push(makeStep("action", `${c.tool}(${JSON.stringify(c.args)})`, { toolCall: { id: ids[i]!, name: c.tool, arguments: c.args } })));
    batch.forEach((c, i) => {
      const result = makeObservationResult(c.tool, c.ok !== false, c.result, { notExecuted: c.notExecuted === true });
      steps.push(makeStep("observation", c.result, { toolCallId: ids[i]!, observationResult: result }));
    });
  }
  return steps;
}

const stateOf = (steps: ReasoningStep[]): KernelState =>
  makeKernelState({ steps, iteration: steps.length, llmCalls: steps.length });

const input = (): KernelInput => makeKernelInput({ task: TASK, availableToolSchemas: [CODE, FILE_WRITE], allToolSchemas: [CODE, FILE_WRITE] });

const WROTE_BOTH: Call[][] = [
  [
    { tool: FILE_WRITE.name, args: { path: "src/a.ts" }, result: "Written to src/a.ts" },
    { tool: FILE_WRITE.name, args: { path: "src/b.ts" }, result: "Written to src/b.ts" },
  ],
];

type Guard = { readonly guard: string; readonly outcome: string; readonly metadata?: Record<string, unknown> };

function proposeModel(state: KernelState, text = ANSWER) {
  const guards: Guard[] = [];
  return Effect.runPromise(
    Effect.gen(function* () {
      const bus = yield* EventBus;
      yield* bus.on("GuardFiredEmitted", (e) => Effect.sync(() => void guards.push({ guard: e.guard, outcome: e.outcome, metadata: e.metadata })));
      return yield* proposeExit({
        state,
        proposal: { proposedBy: "model", kind: "soft", reason: "end_turn", deliverable: modelSynthesisDeliverable({ type: "thought", content: text, iteration: state.iteration }) },
        input: input(),
        maxIterations: 20,
        taskId: "t",
      });
    }).pipe(Effect.provide(EventBusLive)),
  ).then((d) => ({ ...d, guards }));
}

/** A model answer the gate denied: the thought, then the gate's own record. */
function deniedAnswer(): ReasoningStep[] {
  return [
    makeStep("thought", ANSWER),
    makeStep("harness_signal", "denied", { exitGate: { proposedBy: "model", gateDecision: "deny", reason: "end_turn", outstanding: ["x"] } }),
  ];
}

// ─── 1. A call that never ran owes nothing ───────────────────────────────────

describe("a call that never ran is never owed work", () => {
  it("rw-7 shape: both files written, `bun test` refused as shell input: nothing owed, the answer is accepted", async () => {
    const steps = iterations([...WROTE_BOTH, [{ tool: CODE.name, args: { code: "bun test" }, result: "[code-execute did not run]", ok: false, notExecuted: true }]]);
    const state = stateOf(steps);
    expect(blockingWork(openWork(state, input(), ANSWER))).toEqual([]);
    const gated = await proposeModel(state);
    expect(gated.decision).toBe("accept");
  }, 20000);

  it("keeps the honest veto: a write that ran and failed on a deliverable path stays owed (evidence)", async () => {
    const steps = iterations([
      [{ tool: FILE_WRITE.name, args: { path: "src/a.ts" }, result: "Written to src/a.ts" }],
      [{ tool: FILE_WRITE.name, args: { path: "src/b.ts" }, result: "EACCES: permission denied, open 'src/b.ts'", ok: false }],
    ]);
    const state = stateOf(steps);
    const owed = blockingWork(openWork(state, input(), ANSWER));
    expect(owed.map((w) => [w.source, w.basis])).toEqual([["failed-write", "evidence"]]);
    const gated = await proposeModel(state);
    expect(gated.decision).toBe("deny");
  }, 20000);

  it("makeObservationResult keeps the mark only on a failed result", () => {
    expect(makeObservationResult("x", false, "no", { notExecuted: true }).notExecuted).toBe(true);
    expect(makeObservationResult("x", true, "ok", { notExecuted: true }).notExecuted).toBeUndefined();
  });
});

// ─── 2. The model-answer veto is bounded ─────────────────────────────────────

const FAILED_B = (): ReasoningStep[] =>
  iterations([
    [{ tool: FILE_WRITE.name, args: { path: "src/a.ts" }, result: "Written to src/a.ts" }],
    [{ tool: FILE_WRITE.name, args: { path: "src/b.ts" }, result: "EACCES: permission denied, open 'src/b.ts'", ok: false }],
  ]);

describe("the model-answer veto is bounded", () => {
  it(`after ${MODEL_ANSWER_DENIALS_BEFORE_RELEASE} denials with no tool call between, the gate stops refusing: a partial handoff, with a guard event`, async () => {
    const steps = [...FAILED_B(), ...deniedAnswer(), ...deniedAnswer(), makeStep("thought", ANSWER)];
    expect(modelDenialsSinceLastToolCall(steps)).toBe(2);
    const gated = await proposeModel(stateOf(steps));
    expect(gated.decision).toBe("handoff");
    // Honest status: the draft ships as a partial naming what is unfinished, never success.
    expect(gated.state.status).toBe("done");
    expect(String(gated.state.output)).toContain("Unfinished:");
    expect(String(gated.state.output)).toContain("`file-write` call failed");
    const release = gated.guards.find((g) => g.guard === MODEL_ANSWER_BOUND_GUARD);
    expect(release?.outcome).toBe("terminate");
    expect(release?.metadata?.cause).toBe("model-answer-repeated");
    expect(release?.metadata?.denials).toBe(2);
  }, 20000);

  it("one denial is not enough: the second answer is still denied", async () => {
    const gated = await proposeModel(stateOf([...FAILED_B(), ...deniedAnswer(), makeStep("thought", ANSWER)]));
    expect(gated.decision).toBe("deny");
    expect(gated.guards.some((g) => g.guard === MODEL_ANSWER_BOUND_GUARD)).toBe(false);
  }, 20000);

  it("a tool call between the denials resets the count: the model is acting on the list", async () => {
    const retry = iterations([[{ tool: FILE_WRITE.name, args: { path: "src/b.ts" }, result: "EACCES again", ok: false }]]);
    const steps = [...FAILED_B(), ...deniedAnswer(), ...deniedAnswer(), ...retry, makeStep("thought", ANSWER)];
    expect(modelDenialsSinceLastToolCall(steps)).toBe(0);
    expect((await proposeModel(stateOf(steps))).decision).toBe("deny");
  }, 20000);

  it("bounds only a finished answer: a next-step announcement is still denied after 2 denials", async () => {
    const next = "I'll make one more attempt with a different search query:";
    const steps = [...FAILED_B(), ...deniedAnswer(), ...deniedAnswer(), makeStep("thought", next)];
    const gated = await proposeModel(stateOf(steps), next);
    expect(gated.decision).toBe("deny");
    expect(gated.guards.some((g) => g.guard === MODEL_ANSWER_BOUND_GUARD)).toBe(false);
  }, 20000);

  it("a final-answer call is the answer, not a tool call: it does not reset the count", () => {
    const answerCall = makeStep("action", "final-answer({})", { toolCall: { id: "f1", name: "final-answer", arguments: {} } });
    expect(modelDenialsSinceLastToolCall([...FAILED_B(), ...deniedAnswer(), answerCall, ...deniedAnswer()])).toBe(2);
  });
});

// ─── Scripted test-provider runs (zero tokens, the real execution boundary) ──

const config = {
  ...defaultReasoningConfig,
  strategies: { ...defaultReasoningConfig.strategies, reactive: { maxIterations: 10, temperature: 0 } },
};

const def = (s: Schema) => ({
  name: s.name,
  description: s.description,
  parameters: [
    { name: "path", type: "string" as const, description: "path", required: false },
    { name: "content", type: "string" as const, description: "content", required: false },
    { name: "code", type: "string" as const, description: "code", required: false },
  ],
  riskLevel: "low" as const,
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function" as const,
  ...(s.mutatesExternalState !== undefined ? { mutatesExternalState: s.mutatesExternalState } : {}),
});

type Handler = (args: Record<string, unknown>) => Effect.Effect<unknown, ToolExecutionError>;

function scripted(handlers: Readonly<Record<string, Handler>>, turns: Parameters<typeof TestLLMServiceLayer>[0]) {
  const schemas = [CODE, FILE_WRITE];
  const program = Effect.gen(function* () {
    const tools = yield* ToolService;
    for (const s of schemas) yield* tools.register(def(s), handlers[s.name]!);
    return yield* executeReactive({
      taskDescription: TASK,
      taskType: "general",
      memoryContext: "",
      availableTools: schemas.map((s) => s.name),
      availableToolSchemas: schemas.map((s) => ({ ...s, parameters: def(s).parameters })),
      allToolSchemas: schemas.map((s) => ({ ...s, parameters: def(s).parameters })),
      config,
    });
  });
  return Effect.runPromise(provideTestEnvelope(program.pipe(Effect.provide(Layer.merge(TestLLMServiceLayer(turns), createToolsLayer())))));
}

const modelDenials = (steps: readonly ReasoningStep[]) =>
  steps.filter((s) => s.metadata?.exitGate?.proposedBy === "model" && s.metadata.exitGate.gateDecision === "deny");

describe("scripted test-provider runs", () => {
  it("rw-7: files written, `bun test` refused by code-execute (nothing ran), then the answer: the run completes, no veto", async () => {
    const result = await scripted(
      {
        [CODE.name]: () => Effect.succeed(SHELL_REFUSAL),
        [FILE_WRITE.name]: (args) => Effect.succeed(`Written to ${String(args.path)}`),
      },
      [
        { toolCall: { name: FILE_WRITE.name, args: { path: "src/a.ts", content: "fixed a" } } },
        { toolCall: { name: FILE_WRITE.name, args: { path: "src/b.ts", content: "fixed b" } } },
        { toolCall: { name: CODE.name, args: { code: "bun test" } } },
        { text: ANSWER },
        { text: ANSWER },
        { text: ANSWER },
        { text: ANSWER },
      ],
    );
    expect(modelDenials(result.steps)).toEqual([]);
    expect(result.status).toBe("completed");
    expect(String(result.output)).toContain("src/b.ts awaits");
  }, 30000);

  // The stall guard ends this short script after one model denial, so the
  // bound itself is pinned at the gate (the unit pins above).
  it("a write that ran and failed is still owed: the answer is vetoed and the run never reads success", async () => {
    const result = await scripted(
      {
        [CODE.name]: () => Effect.succeed({ executed: true, result: null, output: "(no output)", exitCode: 0 }),
        [FILE_WRITE.name]: (args) =>
          String(args.path).endsWith("b.ts")
            ? Effect.fail(new ToolExecutionError({ message: "EACCES: permission denied, open 'src/b.ts'", toolName: FILE_WRITE.name }))
            : Effect.succeed(`Written to ${String(args.path)}`),
      },
      [
        { toolCall: { name: FILE_WRITE.name, args: { path: "src/a.ts", content: "fixed a" } } },
        { toolCall: { name: FILE_WRITE.name, args: { path: "src/b.ts", content: "fixed b" } } },
        { text: ANSWER },
        { text: ANSWER },
        { text: ANSWER },
        { text: ANSWER },
        { text: ANSWER },
        { text: ANSWER },
      ],
    );
    // Still owed: the gate denies the answer over the failed write, and the run never reads success.
    const denials = modelDenials(result.steps);
    expect(denials.length).toBeGreaterThanOrEqual(1);
    expect(denials.length).toBeLessThanOrEqual(MODEL_ANSWER_DENIALS_BEFORE_RELEASE);
    expect(JSON.stringify(denials[0]!.metadata?.exitGate?.outstanding)).toContain("`file-write` call failed");
    expect(result.status).not.toBe("completed");
  }, 30000);
});
