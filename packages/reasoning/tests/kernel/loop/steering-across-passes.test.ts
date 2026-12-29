// File: tests/kernel/loop/steering-across-passes.test.ts
/**
 * Steering across passes (issue #319), one test per strategy shape.
 *
 * The run's steering carrier is the `reasoning.appliedSteering` run slot
 * (kernel/loop/steering-drain.ts). Zero tokens: scripted LLMs, a fake
 * RunControllerLike that queues the messages, a real run scope.
 *
 * Decisions recorded per strategy (each pinned by an assertion below):
 *   - plan-execute / plan-execute-reflect: one function, one kernel pass per
 *     step with fresh state; steering is carried by the slot (see
 *     steering-drain.test.ts, "steering carried across passes (plan-execute)").
 *   - reflexion: the improve pass is seeded from the generate pass's thread
 *     (`initialMessages: genPass.messages`), so the thread carries the message
 *     itself and the slot adds nothing; the message must appear exactly once.
 *   - tree-of-thought: exactly one kernel pass runs per run, so there is no
 *     later pass to carry into; the message must be applied in that pass.
 *   - a strategy switch inside the reactive kernel re-initialises kernel state;
 *     the slot replays the applied message into the switched thread.
 */
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { EventBus, EventBusLive, rootContext, type AgentEvent, type RunControllerLike, type SteeringMessage } from "@reactive-agents/core";
import { bindRun, runControllerSlot, withRunScope } from "@reactive-agents/core/internal/run-scope";
import {
  LLMService,
  type CompletionRequest,
  type CompletionResponse,
  type StructuredCompletionRequest,
} from "@reactive-agents/llm-provider";
import { executeReflexion } from "../../../src/strategies/reflexion.js";
import { executeTreeOfThought } from "../../../src/strategies/tree-of-thought.js";
import { defaultReasoningConfig } from "../../../src/types/config.js";
import { provideTestEnvelope } from "../../../src/kernel/envelope/run-envelope.js";
import { drainSteeringAtBoundary } from "../../../src/kernel/loop/steering-drain.js";
import { initialKernelState } from "../../../src/kernel/state/kernel-state.js";

const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 };
const msg = (id: string, text: string): SteeringMessage => ({ id, text, queuedAt: 0 });
const ctlWith = (queue: SteeringMessage[]): RunControllerLike => ({
  checkpoint: () => Promise.resolve(undefined),
  drainSteering: () => queue.splice(0, queue.length),
});

/** Scripted LLM: `reply(request)` picks the text; every request is recorded. */
function recordingLLM(requests: CompletionRequest[], reply: (r: CompletionRequest) => string) {
  const respond = (r: CompletionRequest): CompletionResponse => {
    requests.push(r);
    return { content: reply(r), stopReason: "end_turn", usage, model: "test" };
  };
  return Layer.succeed(
    LLMService,
    LLMService.of({
      complete: (r: CompletionRequest) => Effect.succeed(respond(r)),
      stream: (r: CompletionRequest) => {
        const c = respond(r).content;
        return Effect.succeed(
          Stream.fromIterable([
            { type: "text_delta" as const, text: c },
            { type: "content_complete" as const, content: c, stopReason: "end_turn" as const },
            { type: "usage" as const, usage },
          ]),
        );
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

const userTexts = (q: CompletionRequest): string[] =>
  q.messages.flatMap((m) => (m.role === "user" && typeof m.content === "string" ? [m.content] : []));
const turnCount = (q: CompletionRequest, text: string): number =>
  userTexts(q).filter((t) => t === text || t.startsWith(`${text}\n\n`)).length;

const collectApplied = (applied: AgentEvent[]) =>
  Effect.gen(function* () {
    const bus = yield* EventBus;
    yield* bus.on("UserSteeringApplied", (ev) => Effect.sync(() => void applied.push(ev)));
  });

describe("steering across passes: reflexion", () => {
  it("a message applied in the generate pass is in the improve pass's thread exactly once", async () => {
    const requests: CompletionRequest[] = [];
    let critiques = 0;
    const llm = recordingLLM(requests, (r) => {
      const sys = typeof r.systemPrompt === "string" ? r.systemPrompt : "";
      if (sys.includes("critical evaluator") || sys.includes("critique")) {
        critiques += 1;
        return critiques === 1 ? "UNSATISFIED: MARKER-ISSUE the answer is thin." : "SATISFIED: good.";
      }
      return "FINAL ANSWER: done.";
    });
    const queue = [msg("r1", "STEER-REFLEX")];
    const applied: AgentEvent[] = [];
    await Effect.runPromise(
      provideTestEnvelope(
        Effect.gen(function* () {
          yield* collectApplied(applied);
          return yield* executeReflexion({
            taskDescription: "Summarize recursion in two sentences.",
            taskType: "general",
            memoryContext: "",
            availableTools: [],
            availableToolSchemas: [],
            config: defaultReasoningConfig,
          } as never);
        }).pipe(
          Effect.provide(Layer.mergeAll(llm, EventBusLive)),
          withRunScope(rootContext("steer-reflexion", "agent"), bindRun(runControllerSlot, ctlWith(queue))),
        ),
      ),
    );
    const improve = requests.filter((q) => JSON.stringify(q.messages).includes("MARKER-ISSUE") && turnCount(q, "STEER-REFLEX") > 0);
    expect(improve.length).toBeGreaterThan(0);
    for (const q of improve) expect(turnCount(q, "STEER-REFLEX")).toBe(1);
    expect(applied.map((e) => (e as { id: string }).id)).toEqual(["r1"]);
    expect(queue).toEqual([]);
  }, 20000);
});

describe("steering across passes: tree-of-thought", () => {
  it("its single kernel pass applies the message; there is no later pass to carry into", async () => {
    const requests: CompletionRequest[] = [];
    const llm = recordingLLM(requests, () => "FINAL ANSWER: done.");
    const queue = [msg("t1", "STEER-TOT")];
    const applied: AgentEvent[] = [];
    await Effect.runPromise(
      provideTestEnvelope(
        Effect.gen(function* () {
          yield* collectApplied(applied);
          return yield* executeTreeOfThought({
            taskDescription: "Say hello.",
            taskType: "general",
            memoryContext: "",
            availableTools: [],
            availableToolSchemas: [],
            config: defaultReasoningConfig,
          } as never);
        }).pipe(
          Effect.provide(Layer.mergeAll(llm, EventBusLive)),
          withRunScope(rootContext("steer-tot", "agent"), bindRun(runControllerSlot, ctlWith(queue))),
        ),
      ),
    );
    const seen = requests.filter((q) => turnCount(q, "STEER-TOT") > 0);
    expect(seen.length).toBeGreaterThan(0);
    for (const q of seen) expect(turnCount(q, "STEER-TOT")).toBe(1);
    expect(applied.map((e) => (e as { id: string }).id)).toEqual(["t1"]);
    expect(queue).toEqual([]);
  }, 20000);
});

describe("steering carrier is per run (run slot, no module-level state)", () => {
  // RED-ON-CUT: make the carrier a module-level collection keyed by anything
  // shared (e.g. the controller) and the second run replays the first's message.
  it("a second run sharing the controller object does not replay the first run's message", async () => {
    const ctl = ctlWith([msg("a1", "RUN-ONE-ONLY")]);
    const fresh = initialKernelState({ strategy: "reactive", kernelType: "react", maxIterations: 5 });
    const inRun = (runId: string) =>
      Effect.runPromise(
        drainSteeringAtBoundary(fresh, ctl).pipe(
          Effect.provide(EventBusLive),
          withRunScope(rootContext(runId, "agent")),
        ),
      );
    const first = await inRun("iso-1");
    const second = await inRun("iso-2");
    expect(first.messages.filter((m) => "steeringId" in m && m.steeringId === "a1").length).toBe(1);
    expect(second.messages.length).toBe(fresh.messages.length);
  });
});
