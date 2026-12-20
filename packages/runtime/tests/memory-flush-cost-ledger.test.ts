/**
 * Train 5C — moderate memory-flush background LLM calls must flow through
 * run-cost accounting so RunCostFinalized and result.totalCost() include them
 * without blocking run()'s hot path or mutating the settled engine meter.
 */
import { describe, expect, it } from "bun:test";
import { Deferred, Effect, Layer, ManagedRuntime } from "effect";
import {
  BackgroundWorkLive,
  EventBus,
  EventBusLive,
  rootContext,
  type AgentEvent,
} from "@reactive-agents/core";
import { drainRunScopeMisses, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { LLMService, LLMError, TestLLMService, type CompletionRequest, type CompletionResponse } from "@reactive-agents/llm-provider";
import {
  makeObservableLLM,
  makeRunBudgetMeter,
  settleRunMeter,
  withRunBudgetMeter,
} from "@reactive-agents/reasoning";
import { dispatchMemoryFlush } from "../src/engine/phases/memory-flush-dispatch.js";
import { finalizeRunCost, readRunCost } from "../src/engine/finalize/run-cost.js";
import { makeExecutionContext } from "../src/testing/index.js";
import type { ExecutionContext } from "../src/types.js";

const makeResponse = (content: string, usage: Partial<CompletionResponse["usage"]>): CompletionResponse => ({
  content,
  stopReason: "end_turn",
  usage: {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    estimatedCost: 0,
    ...usage,
  },
  model: "test-model",
});

const makeTestLayer = (
  completeImpl: (req: CompletionRequest) => Effect.Effect<CompletionResponse, LLMError>,
) => {
  const base = TestLLMService([]);
  const inner = Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: completeImpl,
      getModelConfig: () => Effect.succeed({ provider: "custom", model: "test-model" }),
    }),
  );
  const llm = makeObservableLLM().pipe(Layer.provide(inner));
  return Layer.mergeAll(BackgroundWorkLive, EventBusLive, llm);
};

const moderateArgs = (runMemoryFlush: (ctx: ExecutionContext) => Effect.Effect<ExecutionContext, never>) => ({
  ctx: makeExecutionContext({ iteration: 2 }),
  entropyLog: [],
  toolCallLog: [{}],
  runMemoryFlush,
});

describe("moderate memory-flush cost ledger (Train 5C)", () => {
  it("includes background memory-flush LLM spend in RunCostFinalized and totalCost() without mutating settled engine meter", async () => {
    const rt = ManagedRuntime.make(
      makeTestLayer(() =>
        Effect.succeed(
          makeResponse('[{"content":"User prefers TypeScript","importance":0.8,"tags":["ts"]}]', {
            inputTokens: 200,
            outputTokens: 40,
            totalTokens: 240,
            estimatedCost: 0.0025,
            priceSource: "price-book",
          }),
        ),
      ),
    );
    const events: AgentEvent[] = [];
    try {
      const outcome = await rt.runPromise(
        withRunScope(rootContext("task-flush-happy", "agent-1"))(
          Effect.gen(function* () {
            const eb = yield* EventBus;
            yield* eb.subscribe((ev) => {
              events.push(ev);
              return Effect.void;
            });
            const llm = yield* LLMService;
            const gate = yield* Deferred.make<void>();
            const engineMeter = makeRunBudgetMeter();
            let flushed = false;

            const resultObj: { metadata: { cost: number; costComplete?: false } } = {
              metadata: { cost: 0.001 },
            };

            yield* withRunBudgetMeter(
              Effect.gen(function* () {
                // Moderate flush is forked off the critical path.
                yield* dispatchMemoryFlush(
                  moderateArgs((ctx) =>
                    Deferred.await(gate).pipe(
                      Effect.zipRight(
                        llm.complete({
                          messages: [{ role: "user", content: "extract memory" }],
                          temperature: 0.1,
                          maxTokens: 256,
                        }),
                      ),
                      Effect.tap(() =>
                        Effect.sync(() => {
                          flushed = true;
                        }),
                      ),
                      Effect.catchAll(() => Effect.void),
                      Effect.as(ctx),
                    ),
                  ),
                );
                // Engine settles its meter right after dispatchMemoryFlush returns.
                settleRunMeter(engineMeter);
              }),
              engineMeter,
            );

            // Hot path did not wait for the background flush.
            expect(flushed).toBe(false);

            yield* finalizeRunCost({
              result: resultObj,
              eb,
              ids: { taskId: "task-flush-happy", agentId: "agent-1" },
            });

            // Now let the background flush run and settle.
            yield* Deferred.succeed(gate, undefined);
            const totalEffect = readRunCost(resultObj);
            expect(totalEffect).toBeDefined();
            const total = yield* totalEffect!;
            return { total, flushed, engineMeterTokens: engineMeter.tokens, metadataCost: resultObj.metadata.cost };
          }),
        ),
      );

      expect(outcome.flushed).toBe(true);
      expect(outcome.metadataCost).toBe(0.001);
      // Settled engine meter must stay untouched by the background flush.
      expect(outcome.engineMeterTokens).toBe(0);
      expect(outcome.total.usd).toBeCloseTo(0.0035, 8);
      expect(outcome.total.complete).toBe(true);

      const finalized = events.filter((e) => e._tag === "RunCostFinalized");
      expect(finalized).toHaveLength(1);
      if (finalized[0]?._tag === "RunCostFinalized") {
        expect(finalized[0].totalCostUsd).toBeCloseTo(0.0035, 8);
        expect(finalized[0].costComplete).toBe(true);
      }

      const llmCompleted = events.filter((e) => e._tag === "LLMRequestCompleted");
      expect(llmCompleted).toHaveLength(1);
      if (llmCompleted[0]?._tag === "LLMRequestCompleted") {
        expect(llmCompleted[0].taskId).toBe("task-flush-happy");
        expect(llmCompleted[0].tokensUsed).toBe(240);
      }
    } finally {
      await rt.dispose();
    }
  }, 15000);

  it("settles RunCostFinalized cleanly when the background memory-flush LLM call fails", async () => {
    const rt = ManagedRuntime.make(
      makeTestLayer(() => Effect.fail(new LLMError({ message: "provider down", provider: "custom" }))),
    );
    const events: AgentEvent[] = [];
    try {
      const total = await rt.runPromise(
        withRunScope(rootContext("task-flush-error", "agent-1"))(
          Effect.gen(function* () {
            const eb = yield* EventBus;
            yield* eb.subscribe((ev) => {
              events.push(ev);
              return Effect.void;
            });
            const llm = yield* LLMService;
            const resultObj = { metadata: { cost: 0.002 } };

            yield* dispatchMemoryFlush(
              moderateArgs((ctx) =>
                llm
                  .complete({ messages: [{ role: "user", content: "extract" }] })
                  .pipe(Effect.catchAll(() => Effect.void), Effect.as(ctx)),
              ),
            );

            yield* finalizeRunCost({
              result: resultObj,
              eb,
              ids: { taskId: "task-flush-error", agentId: "agent-1" },
            });

            return yield* readRunCost(resultObj)!;
          }),
        ),
      );

      expect(total.usd).toBeCloseTo(0.002, 8);
      expect(total.complete).toBe(true);
      const finalized = events.filter((e) => e._tag === "RunCostFinalized");
      expect(finalized).toHaveLength(1);
      const llmCompleted = events.filter((e) => e._tag === "LLMRequestCompleted");
      expect(llmCompleted).toHaveLength(1);
    } finally {
      await rt.dispose();
    }
  }, 15000);

  it("marks RunCostFinalized incomplete when the background memory-flush LLM call is unpriced", async () => {
    const rt = ManagedRuntime.make(
      makeTestLayer(() =>
        Effect.succeed(
          makeResponse("[]", {
            inputTokens: 50,
            outputTokens: 10,
            totalTokens: 60,
            estimatedCost: undefined,
            priceSource: "unknown",
          }),
        ),
      ),
    );
    const events: AgentEvent[] = [];
    try {
      const total = await rt.runPromise(
        withRunScope(rootContext("task-flush-unpriced", "agent-1"))(
          Effect.gen(function* () {
            const eb = yield* EventBus;
            yield* eb.subscribe((ev) => {
              events.push(ev);
              return Effect.void;
            });
            const llm = yield* LLMService;
            const resultObj = { metadata: { cost: 0.002 } };

            yield* dispatchMemoryFlush(
              moderateArgs((ctx) =>
                llm
                  .complete({ messages: [{ role: "user", content: "extract" }] })
                  .pipe(Effect.catchAll(() => Effect.void), Effect.as(ctx)),
              ),
            );

            yield* finalizeRunCost({
              result: resultObj,
              eb,
              ids: { taskId: "task-flush-unpriced", agentId: "agent-1" },
            });

            return yield* readRunCost(resultObj)!;
          }),
        ),
      );

      expect(total.usd).toBeCloseTo(0.002, 8);
      expect(total.complete).toBe(false);
      const finalized = events.filter((e) => e._tag === "RunCostFinalized");
      expect(finalized).toHaveLength(1);
      if (finalized[0]?._tag === "RunCostFinalized") {
        expect(finalized[0].costComplete).toBe(false);
      }
    } finally {
      await rt.dispose();
    }
  }, 15000);

  it("does not record a run-scope miss when dispatchMemoryFlush runs outside a RunScope", async () => {
    drainRunScopeMisses();
    const rt = ManagedRuntime.make(BackgroundWorkLive);
    try {
      await rt.runPromise(dispatchMemoryFlush(moderateArgs((ctx) => Effect.succeed(ctx))));
      await rt.dispose();
      expect(drainRunScopeMisses()).toEqual([]);
    } finally {
      await rt.dispose();
    }
  }, 15000);
});
