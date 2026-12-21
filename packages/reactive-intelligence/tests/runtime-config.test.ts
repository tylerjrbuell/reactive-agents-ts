import { describe, test, expect } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { EventBus, EventBusLive, EntropySensorService } from "@reactive-agents/core";
import { createReactiveIntelligenceLayer } from "../src/runtime.js";
import { LearningEngineService, type SkillStore } from "../src/learning/learning-engine.js";
import { ReactiveControllerService } from "../src/controller/controller-service.js";

const highSignalRun = {
  modelId: "claude-3.5",
  taskDescription: "write a function to sort an array",
  strategy: "react",
  outcome: "success" as const,
  entropyHistory: [
    { composite: 0.5, trajectory: { shape: "flat" } },
    { composite: 0.35, trajectory: { shape: "converging" } },
    { composite: 0.25, trajectory: { shape: "converging" } },
  ],
  totalTokens: 1200,
  durationMs: 3000,
  temperature: 0.7,
  maxIterations: 10,
};

function makeRecordingSkillStore(): { store: SkillStore; entries: unknown[] } {
  const entries: unknown[] = [];
  const store: SkillStore = {
    store: (entry) =>
      Effect.sync(() => {
        entries.push(entry);
        return entry;
      }),
  };
  return { store, entries };
}

describe("createReactiveIntelligenceLayer — learning.skillSynthesis", () => {
  test("default (false) skips skill synthesis while calibration and bandit still update", async () => {
    const { store, entries } = makeRecordingSkillStore();
    const layer = createReactiveIntelligenceLayer(
      { calibrationDbPath: ":memory:" },
      store,
    ).pipe(Layer.provide(EventBusLive));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const learning = yield* LearningEngineService;
        return yield* learning.onRunCompleted(highSignalRun);
      }).pipe(Effect.provide(layer)),
    );

    expect(result.calibrationUpdated).toBe(true);
    expect(result.banditUpdated).toBe(true);
    expect(result.skillSynthesized).toBe(false);
    expect(result.skillFragment).toBeUndefined();
    expect(entries.length).toBe(0);
  });

  test("learning.skillSynthesis: true synthesizes and persists skill on high-signal run", async () => {
    const { store, entries } = makeRecordingSkillStore();
    const layer = createReactiveIntelligenceLayer(
      {
        calibrationDbPath: ":memory:",
        learning: { skillSynthesis: true },
      },
      store,
    ).pipe(Layer.provide(EventBusLive));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const learning = yield* LearningEngineService;
        return yield* learning.onRunCompleted(highSignalRun);
      }).pipe(Effect.provide(layer)),
    );

    expect(result.calibrationUpdated).toBe(true);
    expect(result.banditUpdated).toBe(true);
    expect(result.skillSynthesized).toBe(true);
    expect(result.skillFragment).toBeDefined();
    expect(entries.length).toBe(1);
  });

  test("partial learning config preserves default skillSynthesis: false", async () => {
    const { store, entries } = makeRecordingSkillStore();
    const layer = createReactiveIntelligenceLayer(
      {
        calibrationDbPath: ":memory:",
        learning: { banditStrategySelection: { enabled: true } },
      },
      store,
    ).pipe(Layer.provide(EventBusLive));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const learning = yield* LearningEngineService;
        return yield* learning.onRunCompleted(highSignalRun);
      }).pipe(Effect.provide(layer)),
    );

    expect(result.skillSynthesized).toBe(false);
    expect(entries.length).toBe(0);
  });
});

describe("createReactiveIntelligenceLayer — entropy.enabled", () => {
  const makeObservingEventBus = () => {
    const registeredTags: string[] = [];
    const layer = Layer.effect(
      EventBus,
      Effect.gen(function* () {
        const real = yield* EventBus;
        return {
          publish: real.publish,
          subscribe: real.subscribe,
          on: (<T extends Parameters<typeof real.on>[0]>(
            tag: T,
            handler: Parameters<typeof real.on>[1],
          ) => {
            registeredTags.push(tag);
            return real.on(tag, handler);
          }) as typeof real.on,
        };
      }),
    ).pipe(Layer.provide(EventBusLive));
    return { layer, registeredTags };
  };

  test("default (enabled: true) composes EntropySensorService and calibration subscriber", async () => {
    const { layer: busLayer, registeredTags } = makeObservingEventBus();
    const riLayer = createReactiveIntelligenceLayer({
      calibrationDbPath: ":memory:",
    }).pipe(Layer.provide(busLayer));

    const hasSensor = await Effect.runPromise(
      Effect.gen(function* () {
        const sensor = yield* Effect.serviceOption(EntropySensorService);
        return Option.isSome(sensor);
      }).pipe(Effect.provide(riLayer)),
    );

    expect(hasSensor).toBe(true);
    expect(registeredTags).toContain("EntropyScored");
    expect(registeredTags).toContain("TaskCompleted");
  });

  test("entropy.enabled: false omits EntropySensorService and calibration subscriber while keeping learning + controller", async () => {
    const { layer: busLayer, registeredTags } = makeObservingEventBus();
    const riLayer = createReactiveIntelligenceLayer({
      calibrationDbPath: ":memory:",
      entropy: { enabled: false },
    }).pipe(Layer.provide(busLayer));

    const services = await Effect.runPromise(
      Effect.gen(function* () {
        const sensor = yield* Effect.serviceOption(EntropySensorService);
        const learning = yield* Effect.serviceOption(LearningEngineService);
        const controller = yield* Effect.serviceOption(ReactiveControllerService);
        return {
          hasSensor: Option.isSome(sensor),
          hasLearning: Option.isSome(learning),
          hasController: Option.isSome(controller),
        };
      }).pipe(Effect.provide(riLayer)),
    );

    expect(services.hasSensor).toBe(false);
    expect(services.hasLearning).toBe(true);
    expect(services.hasController).toBe(true);
    expect(registeredTags).not.toContain("EntropyScored");
    expect(registeredTags).not.toContain("TaskCompleted");
  });
});
