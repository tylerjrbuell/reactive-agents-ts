// File: tests/kernel/loop/steering-drain.test.ts
/**
 * Steering messages are applied at the iteration boundary (kernel/loop/steering-drain.ts).
 *
 * Zero tokens: a scripted LLM + a mock tool service drive the REAL ReAct loop
 * through `executeReactive`, and a fake RunControllerLike queues the messages.
 *   1. a message drained at the second boundary is a user turn in the second
 *      model call (after the first tool result, never between a call and its
 *      result), and stays in every later call;
 *   2. two messages keep FIFO order; a controller without `drainSteering`
 *      applies nothing;
 *   3. `UserSteeringApplied` carries the iteration whose model call sees it,
 *      and a `user-steering` ledger fact records it;
 *   4. the drain itself changes neither `iteration` nor `llmCalls`;
 *   5. plan-execute (every step runs the kernel) applies it too;
 *   6. a stop wins: nothing is drained and the queue stays unconsumed;
 *   7. compaction never drops a steering message.
 */
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref, Stream } from "effect";
import { EventBus, EventBusLive, rootContext, type AgentEvent, type RunControllerLike, type SteeringMessage } from "@reactive-agents/core";
import { bindRun, runControllerSlot, withRunScope } from "@reactive-agents/core/internal/run-scope";
import {
  LLMService,
  TestLLMServiceLayer,
  type CompletionRequest,
  type CompletionResponse,
  type StreamEvent,
  type StructuredCompletionRequest,
} from "@reactive-agents/llm-provider";
import { executeReactive } from "../../../src/strategies/reactive.js";
import { executePlanExecute } from "../../../src/strategies/plan-execute.js";
import { defaultReasoningConfig } from "../../../src/types/config.js";
import { mockToolServiceLayer } from "../../../src/testing/tool-service-mock.js";
import { buildRunEnvelope, provideTestEnvelope } from "../../../src/kernel/envelope/run-envelope.js";
import { drainSteeringAtBoundary } from "../../../src/kernel/loop/steering-drain.js";
import { initialKernelState } from "../../../src/kernel/state/kernel-state.js";
import { compact } from "../../../src/assembly/compaction.js";

const SCHEMAS = [
  { name: "file-read", description: "Read a file.", parameters: [{ name: "path", type: "string", required: true, description: "path" }] },
];
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 };
const callTurn = (id: string, path: string): readonly StreamEvent[] => [
  { type: "tool_use_start", id, name: "file-read" },
  { type: "tool_use_delta", input: JSON.stringify({ path }) },
  { type: "content_complete", content: "", stopReason: "tool_use" },
  { type: "usage", usage },
];
const answerTurn: readonly StreamEvent[] = [
  { type: "text_delta", text: "FINAL ANSWER: done." },
  { type: "content_complete", content: "FINAL ANSWER: done.", stopReason: "end_turn" },
  { type: "usage", usage },
];

/** Call 1 and 2 read a file; call 3 answers. Every request is recorded. */
function scriptedLLM(requests: CompletionRequest[]) {
  const turns = [callTurn("c1", "./a.txt"), callTurn("c2", "./b.txt"), answerTurn];
  return Layer.succeed(
    LLMService,
    LLMService.of({
      complete: (_r: CompletionRequest) =>
        Effect.succeed<CompletionResponse>({ content: "", stopReason: "end_turn", usage, model: "test" }),
      stream: (request: CompletionRequest) => {
        requests.push(request);
        return Effect.succeed(Stream.fromIterable(turns[Math.min(requests.length - 1, turns.length - 1)]!));
      },
      completeStructured: <A>(_r: StructuredCompletionRequest<A>) => Effect.die("unused"),
      embed: (t: readonly string[]) => Effect.succeed(t.map(() => [0])),
      countTokens: (m: readonly unknown[]) => Effect.succeed(m.length),
      getModelConfig: () => Effect.succeed({ provider: "ollama", model: "test-model" }),
      getStructuredOutputCapabilities: () =>
        Effect.succeed({ nativeJsonMode: false, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
      capabilities: () =>
        Effect.succeed({ supportsToolCalling: true, supportsStreaming: true, supportsSystemPrompt: true, supportsLogprobs: false, supportsNativeStreaming: true, supportsPromptCaching: false }),
    }),
  );
}

const toolLayer = mockToolServiceLayer({
  execute: () => Effect.succeed({ success: true, result: "file contents here" }),
  getTool: (name: string) => Effect.succeed({ name, description: "test", parameters: SCHEMAS[0]!.parameters }),
});

const msg = (id: string, text: string): SteeringMessage => ({ id, text, queuedAt: 0 });

/** A controller whose steering queue yields `perBoundary[n]` at the n-th drain (boundary). */
const controller = (perBoundary: readonly (readonly SteeringMessage[])[], drains = { n: 0 }): RunControllerLike => ({
  checkpoint: () => Promise.resolve(undefined),
  drainSteering: () => perBoundary[drains.n++] ?? [],
});

const runReact = (ctl: RunControllerLike) => {
  const requests: CompletionRequest[] = [];
  const events: AgentEvent[] = [];
  const result = Effect.runPromise(
    Effect.gen(function* () {
      const bus = yield* EventBus;
      const seen = yield* Ref.make<AgentEvent[]>([]);
      yield* bus.on("UserSteeringApplied", (ev) => Ref.update(seen, (xs) => [...xs, ev]));
      const r = yield* executeReactive({
        taskDescription: "Read ./a.txt then ./b.txt with file-read and report.",
        taskType: "research",
        memoryContext: "",
        availableTools: ["file-read"],
        availableToolSchemas: SCHEMAS,
        config: {
          ...defaultReasoningConfig,
          strategies: {
            ...defaultReasoningConfig.strategies,
            reactive: { ...defaultReasoningConfig.strategies.reactive, maxIterations: 10, maxIterationsExplicit: true },
          },
        },
        maxIterations: 10,
      } as never);
      events.push(...(yield* Ref.get(seen)));
      return r;
    }).pipe(
      Effect.provide(Layer.mergeAll(scriptedLLM(requests), toolLayer, EventBusLive)),
      withRunScope(rootContext("steer-run", "agent"), bindRun(runControllerSlot, ctl)),
      (eff) => provideTestEnvelope(eff, buildRunEnvelope({ harness: { lazyDisclosure: false } })),
    ),
  );
  return result.then((r) => ({ r, requests, events }));
};

const roles = (q: CompletionRequest): string[] => q.messages.map((m) => m.role);
const userTexts = (q: CompletionRequest): string[] =>
  q.messages.flatMap((m) => (m.role === "user" && typeof m.content === "string" ? [m.content] : []));
/** The tail stage may append the standing frame to the last user turn, so match the text or its prefix. */
const isTurn = (t: string, text: string): boolean => t === text || t.startsWith(`${text}\n\n`);
const turnIndex = (q: CompletionRequest, text: string): number => userTexts(q).findIndex((t) => isTurn(t, text));
const has = (q: CompletionRequest, text: string): boolean => turnIndex(q, text) >= 0;

describe("steering applied at the iteration boundary (ReAct)", () => {
  it("a message drained at the second boundary is a user turn in model call 2 onward, after the first result", async () => {
    const { r, requests } = await runReact(controller([[], [msg("m1", "X")]]));
    expect(r.status).toBe("completed");
    expect(requests.length).toBe(3);
    expect(has(requests[0]!, "X")).toBe(false);
    expect(has(requests[1]!, "X")).toBe(true);
    expect(has(requests[2]!, "X")).toBe(true);
    // Never between a tool call and its result: the user turn comes after the tool result.
    const r1 = roles(requests[1]!);
    const at = requests[1]!.messages.findIndex((m) => m.role === "user" && typeof m.content === "string" && isTurn(m.content, "X"));
    expect(at).toBeGreaterThan(r1.indexOf("tool"));
    expect(r1.indexOf("tool")).toBe(r1.indexOf("assistant") + 1);
    // The goal stays the task, never the steering text.
    expect(userTexts(requests[1]!).some((t) => t.includes("Read ./a.txt then ./b.txt"))).toBe(true);
  }, 20000);

  it("two messages in one drain keep FIFO order", async () => {
    const { requests } = await runReact(controller([[], [msg("m1", "FIRST-Q"), msg("m2", "SECOND-Q")]]));
    const first = turnIndex(requests[1]!, "FIRST-Q");
    expect(first).toBeGreaterThanOrEqual(0);
    expect(turnIndex(requests[1]!, "SECOND-Q")).toBe(first + 1);
  }, 20000);

  it("a controller without drainSteering applies nothing", async () => {
    const { r, requests, events } = await runReact({ checkpoint: () => Promise.resolve(undefined) });
    expect(r.status).toBe("completed");
    expect(requests.length).toBe(3);
    expect(events).toEqual([]);
  }, 20000);

  it("publishes UserSteeringApplied once per message with the iteration of the model call that sees it", async () => {
    const { events } = await runReact(controller([[], [msg("m1", "X"), msg("m2", "Y")]]));
    expect(events.map((e) => (e as { id: string }).id)).toEqual(["m1", "m2"]);
    for (const e of events) {
      expect((e as { iteration: number }).iteration).toBe(2);
      expect((e as { runId: string }).runId).toBe("steer-run");
    }
  }, 20000);
});

describe("drainSteeringAtBoundary", () => {
  const base = initialKernelState({ strategy: "reactive", kernelType: "react", maxIterations: 5 });
  const drain = (state: typeof base, ctl: RunControllerLike) =>
    Effect.runPromise(drainSteeringAtBoundary(state, ctl).pipe(Effect.provide(EventBusLive)));

  it("changes neither iteration nor llmCalls; records a ledger fact and a marked user turn", async () => {
    const state = { ...base, iteration: 1 };
    const next = await drain(state, controller([[msg("m1", "  steer   me  ")]]));
    expect(next.iteration).toBe(1);
    expect(next.llmCalls).toBe(state.llmCalls);
    const turn = next.messages[next.messages.length - 1]!;
    expect(turn).toEqual({ role: "user", content: "  steer   me  ", steeringId: "m1" });
    const fact = next.ledger.filter((e) => e.kind === "user-steering");
    expect(fact).toEqual([expect.objectContaining({ kind: "user-steering", id: "m1", preview: "steer me", iteration: 2 })]);
  });

  // RED-ON-CUT: restore `ctx?.runId ?? state.taskId` and the event carries the
  // task id in its runId field.
  it("outside a run scope the message is applied but no event carries a task id as runId", async () => {
    const seen: AgentEvent[] = [];
    const next = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.on("UserSteeringApplied", (ev) => Effect.sync(() => void seen.push(ev)));
        return yield* drainSteeringAtBoundary({ ...base, taskId: "task-not-run" }, controller([[msg("m1", "X")]]));
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(next.messages[next.messages.length - 1]).toEqual({ role: "user", content: "X", steeringId: "m1" });
    expect(seen).toEqual([]);
  });

  it("defers while the next step is an act step: no drain, queue untouched", async () => {
    const drains = { n: 0 };
    const acting = { ...base, status: "acting" as const };
    expect(await drain(acting, controller([[msg("m1", "X")]], drains))).toBe(acting);
    expect(drains.n).toBe(0);
  });

  it("returns the same state when the queue is empty, absent, or throws", async () => {
    expect(await drain(base, controller([]))).toBe(base);
    expect(await drain(base, { checkpoint: () => Promise.resolve(undefined) })).toBe(base);
    const throwing: RunControllerLike = {
      checkpoint: () => Promise.resolve(undefined),
      drainSteering: () => {
        throw new Error("queue down");
      },
    };
    expect(await drain(base, throwing)).toBe(base);
  });
});

describe("a stop wins over steering", () => {
  it("does not drain on a stop pass: the queue stays unconsumed", async () => {
    const drains = { n: 0 };
    const ctl: RunControllerLike = {
      checkpoint: () => Promise.resolve({ stop: true as const }),
      drainSteering: () => {
        drains.n++;
        return [msg("m1", "X")];
      },
    };
    await runReact(ctl);
    expect(drains.n).toBe(0);
  }, 20000);
});

describe("compaction keeps steering messages", () => {
  it("a steering turn in the oldest, droppable position survives an over-budget compaction", () => {
    const big = "x".repeat(3000);
    const messages = [
      { role: "user", content: "goal" },
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "t", arguments: {} }] },
      { role: "tool_result", toolCallId: "a", toolName: "t", content: big },
      { role: "user", content: "STEER", steering: true as const },
      { role: "assistant", content: "", toolCalls: [{ id: "b", name: "t", arguments: {} }] },
      { role: "tool_result", toolCallId: "b", toolName: "t", content: big },
      { role: "assistant", content: "", toolCalls: [{ id: "c", name: "t", arguments: {} }] },
      { role: "tool_result", toolCallId: "c", toolName: "t", content: big },
    ];
    const resultInfo = new Map([
      ["a", { ref: "_tool_result_a", preserve: false }],
      ["b", { ref: "_tool_result_b", preserve: false }],
      ["c", { ref: "_tool_result_c", preserve: false }],
    ]);
    const out = compact({ messages, limitChars: 4000, resultInfo });
    expect(out.shrank).toBe(true);
    expect(out.droppedBlocks).toBeGreaterThan(0);
    expect(out.messages.some((m) => m.role === "user" && m.content === "STEER")).toBe(true);
  });
});

// A strategy that starts each pass from fresh kernel state (plan-execute: one
// kernel pass per step) still carries a message applied in an earlier pass: the
// shared drain replays it from the run's carrier into the next pass, once.
// RED-ON-CUT: delete the carrier replay in steering-drain.ts and step B's
// model call no longer holds the message.
describe("steering carried across passes (plan-execute)", () => {
  it("a message applied in step A's pass is in step B's thread exactly once, and is not left unconsumed", async () => {
    const PLAN = {
      steps: [
        { title: "Step A", instruction: "Summarize the ALPHA findings.", type: "composite", toolHints: ["file-read"] },
        { title: "Step B", instruction: "Summarize the BETA findings.", type: "composite", toolHints: ["file-read"] },
      ],
    };
    const requests: CompletionRequest[] = [];
    const record = (request: CompletionRequest): CompletionResponse => {
      requests.push(request);
      const planning = JSON.stringify(request.messages).includes("planning agent");
      return {
        content: planning ? JSON.stringify(PLAN) : "FINAL ANSWER: done.",
        stopReason: "end_turn" as const,
        usage,
        model: "test",
      };
    };
    const scenario = Layer.succeed(
      LLMService,
      LLMService.of({
        complete: (r: CompletionRequest) => Effect.succeed<CompletionResponse>(record(r)),
        stream: (r: CompletionRequest) => {
          record(r);
          return Effect.succeed(Stream.fromIterable(answerTurn));
        },
        completeStructured: <A>(_r: StructuredCompletionRequest<A>) => Effect.die("unused"),
        embed: (t: readonly string[]) => Effect.succeed(t.map(() => [0])),
        countTokens: (m: readonly unknown[]) => Effect.succeed(m.length),
        getModelConfig: () => Effect.succeed({ provider: "ollama", model: "test-model" }),
        getStructuredOutputCapabilities: () =>
          Effect.succeed({ nativeJsonMode: false, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
        capabilities: () =>
          Effect.succeed({ supportsToolCalling: true, supportsStreaming: true, supportsSystemPrompt: true, supportsLogprobs: false, supportsNativeStreaming: true, supportsPromptCaching: false }),
      }),
    );
    const queue: SteeringMessage[] = [msg("p1", "STEER-ZED")];
    const ctl: RunControllerLike = {
      checkpoint: () => Promise.resolve(undefined),
      drainSteering: () => queue.splice(0, queue.length),
    };
    const applied: AgentEvent[] = [];
    await Effect.runPromise(
      provideTestEnvelope(
        Effect.gen(function* () {
          const bus = yield* EventBus;
          yield* bus.on("UserSteeringApplied", (ev) => Effect.sync(() => void applied.push(ev)));
          return yield* executePlanExecute({
            taskDescription: "Write a two-part findings report.",
            taskType: "simple",
            memoryContext: "",
            availableTools: ["file-read"],
            availableToolSchemas: SCHEMAS,
            config: defaultReasoningConfig,
          } as never);
        }).pipe(
          Effect.provide(Layer.mergeAll(scenario, toolLayer, EventBusLive)),
          withRunScope(rootContext("steer-plan", "agent"), bindRun(runControllerSlot, ctl)),
        ),
      ),
    );
    const mentions = (q: CompletionRequest, text: string): boolean => JSON.stringify(q.messages).includes(text);
    const stepA = requests.filter((q) => mentions(q, "ALPHA findings"));
    const stepB = requests.filter((q) => mentions(q, "BETA findings"));
    expect(stepA.length).toBeGreaterThan(0);
    expect(stepB.length).toBeGreaterThan(0);
    expect(stepA.every((q) => has(q, "STEER-ZED"))).toBe(true);
    for (const q of stepB) expect(userTexts(q).filter((t) => isTurn(t, "STEER-ZED")).length).toBe(1);
    expect(applied.map((e) => (e as { id: string }).id)).toEqual(["p1"]);
    expect(queue).toEqual([]);
  }, 20000);
});
