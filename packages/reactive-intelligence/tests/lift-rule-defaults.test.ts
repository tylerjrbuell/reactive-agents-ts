import { describe, test, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { defaultReactiveIntelligenceConfig } from "../src/types.js";
import {
  createReactiveIntelligenceLayer,
  resolveControllerConfig,
} from "../src/runtime.js";
import {
  LearningEngineService,
  LearningEngineServiceLive,
} from "../src/learning/learning-engine.js";
import { CalibrationStore } from "../src/calibration/calibration-store.js";
import { BanditStore } from "../src/learning/bandit-store.js";

const highSignalRun = {
  modelId: "claude-sonnet-4",
  taskDescription: "write a function to sort an array",
  strategy: "reactive",
  outcome: "success" as const,
  entropyHistory: [
    { composite: 0.4, trajectory: { shape: "flat" } },
    { composite: 0.25, trajectory: { shape: "converging" } },
    { composite: 0.15, trajectory: { shape: "converging" } },
  ],
  totalTokens: 900,
  durationMs: 2000,
  temperature: 0.5,
  maxIterations: 10,
};

describe("Lift-Rule default-on vs opt-in boundaries", () => {
  test("defaultReactiveIntelligenceConfig keeps behavioral mutations and skill synthesis opt-in", () => {
    expect(defaultReactiveIntelligenceConfig.controller.earlyStop).toBe(false);
    expect(defaultReactiveIntelligenceConfig.controller.strategySwitch).toBe(false);
    expect(defaultReactiveIntelligenceConfig.learning.skillSynthesis).toBe(false);
    expect(defaultReactiveIntelligenceConfig.learning.banditStrategySelection).toBeUndefined();
    expect(defaultReactiveIntelligenceConfig.entropy.semanticEntropy).toBe(false);
  });

  test("defaultReactiveIntelligenceConfig keeps zero-token diagnostics and toolFailureRedirect on", () => {
    expect(defaultReactiveIntelligenceConfig.entropy.enabled).toBe(true);
    expect(defaultReactiveIntelligenceConfig.entropy.tokenEntropy).toBe(true);
    expect(defaultReactiveIntelligenceConfig.entropy.trajectoryTracking).toBe(true);
    expect(defaultReactiveIntelligenceConfig.controller.toolFailureRedirect).toBe(true);
  });

  test("resolveControllerConfig defaults keep controller composed for toolFailureRedirect only", () => {
    expect(resolveControllerConfig()).toEqual({
      composed: true,
      earlyStop: false,
      strategySwitch: false,
      toolFailureRedirect: true,
    });
  });

  test("LearningEngineServiceLive defaults skillSynthesis to false", async () => {
    const layer = LearningEngineServiceLive(
      new CalibrationStore(":memory:"),
      new BanditStore(":memory:"),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const learning = yield* LearningEngineService;
        return yield* learning.onRunCompleted(highSignalRun);
      }).pipe(Effect.provide(layer)),
    );

    expect(result.calibrationUpdated).toBe(true);
    expect(result.banditUpdated).toBe(true);
    expect(result.skillSynthesized).toBe(false);
  });
});

describe("createReactiveIntelligenceLayer wires subscribeEntropyScoring safely", () => {
  test("scores non-kernel strategies and skips inline kernel strategies (no FM-C3 double-scoring)", async () => {
    const riLayer = createReactiveIntelligenceLayer({
      calibrationDbPath: ":memory:",
    }).pipe(Layer.provide(EventBusLive));
    const testLayer = Layer.merge(EventBusLive, riLayer);

    const scored: Extract<AgentEvent, { _tag: "EntropyScored" }>[] = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const eventBus = yield* EventBus;
        yield* eventBus.on("EntropyScored", (event) =>
          Effect.sync(() => {
            scored.push(event);
          }),
        );

        const nonKernel = ["blueprint", "code-action", "adaptive"] as const;
        for (const strategy of nonKernel) {
          yield* eventBus.publish({
            _tag: "ReasoningStepCompleted",
            taskId: `non-kernel-${strategy}`,
            strategy,
            step: 1,
            totalSteps: 4,
            thought: "Evaluating next step for non-kernel strategy execution.",
          });
        }

        const inlineKernel = [
          "reactive",
          "plan-execute",
          "plan-execute-reflect",
          "tree-of-thought",
          "reflexion",
          "direct",
        ] as const;
        for (const strategy of inlineKernel) {
          yield* eventBus.publish({
            _tag: "ReasoningStepCompleted",
            taskId: `inline-${strategy}`,
            strategy,
            step: 1,
            totalSteps: 4,
            thought: "Evaluating next step for inline kernel strategy execution.",
          });
        }

        yield* Effect.sleep("20 millis");
      }).pipe(Effect.provide(testLayer)),
    );

    const scoredTaskIds = scored.map((e) => e.taskId).sort();
    expect(scoredTaskIds).toEqual([
      "non-kernel-adaptive",
      "non-kernel-blueprint",
      "non-kernel-code-action",
    ]);
  });
});
