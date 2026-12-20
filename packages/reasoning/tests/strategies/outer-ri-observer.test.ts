import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import {
  scoreOuterPass,
  type OuterCalibration,
  type OuterEntropyEntry,
  type OuterRiBudget,
} from "../../src/strategies/substrate/outer-ri-observer.js";
import { scoreReflectionAndDispatch } from "../../src/strategies/plan-execute/reflection-entropy.js";
import { makePlan } from "../../src/testing/kernel-fixtures.js";
import type { StrategyServices } from "../../src/kernel/utils/service-utils.js";

type SensorType = StrategyServices["entropySensor"] extends Option.Option<infer T> ? T : never;
type ControllerType = StrategyServices["reactiveController"] extends Option.Option<infer T> ? T : never;
type DispatcherType = StrategyServices["dispatcher"] extends Option.Option<infer T> ? T : never;
type EventBusType = StrategyServices["eventBus"] extends Option.Option<infer T> ? T : never;

function makeStrategyServices(overrides: Partial<StrategyServices>): StrategyServices {
  return {
    entropySensor: Option.none(),
    reactiveController: Option.none(),
    dispatcher: Option.none(),
    eventBus: Option.none(),
    promptService: Option.none(),
    memoryService: Option.none(),
    toolService: Option.none(),
    verificationService: Option.none(),
    guardrailService: Option.none(),
    costService: Option.none(),
    observabilityService: Option.none(),
    ...overrides,
  } satisfies StrategyServices;
}

const trajectory = { shape: "rising", derivative: 0.2, momentum: 0.1 };
const calibratedThresholds: OuterCalibration = {
  highEntropyThreshold: 0.55,
  convergenceThreshold: 0.22,
  calibrated: true,
  sampleCount: 42,
};

function makeServices(capture: {
  calibrations: OuterCalibration[];
  histories: number[];
  events: string[];
  modelIds: string[];
}): StrategyServices {
  const entropySensor: Partial<SensorType> = {
    score: () => Effect.succeed({ composite: 0.72, trajectory, sources: { behavioral: 0.3 } }) as ReturnType<SensorType["score"]>,
    getCalibration: (modelId: string) =>
      Effect.sync(() => {
        capture.modelIds.push(modelId);
        return calibratedThresholds;
      }) as ReturnType<SensorType["getCalibration"]>,
  };
  const reactiveController: Partial<ControllerType> = {
    evaluate: (req: Parameters<ControllerType["evaluate"]>[0]) =>
      Effect.sync(() => {
        capture.calibrations.push(req.calibration);
        capture.histories.push(req.entropyHistory.length);
        return [{ decision: "early-stop", reason: "above calibrated threshold" }];
      }) as ReturnType<ControllerType["evaluate"]>,
  };
  const dispatcher: Partial<DispatcherType> = {
    dispatch: () =>
      Effect.succeed({
        appliedPatches: [{ decisionType: "early-stop", patch: { kind: "early-stop" } }],
        skipped: [{ decisionType: "compress", reason: "over-budget" }],
        totalCost: { tokens: 12, latencyMs: 3 },
      }) as ReturnType<DispatcherType["dispatch"]>,
  };
  const eventBus: Partial<EventBusType> = {
    publish: (e: Parameters<EventBusType["publish"]>[0]) =>
      Effect.sync(() => void capture.events.push(e._tag)) as ReturnType<EventBusType["publish"]>,
  };
  return makeStrategyServices({
    entropySensor: Option.some(entropySensor as SensorType),
    reactiveController: Option.some(reactiveController as ControllerType),
    dispatcher: Option.some(dispatcher as DispatcherType),
    eventBus: Option.some(eventBus as EventBusType),
  });
}

describe("scoreOuterPass (Phase 7A.3 shared outer-loop RI observer)", () => {
  it("loads real ModelCalibration thresholds and publishes all RI events with parity between ToT and plan-execute", async () => {
    const totCapture = { calibrations: [], histories: [], events: [], modelIds: [] };
    const perCapture = { calibrations: [], histories: [], events: [], modelIds: [] };
    const totBudget: OuterRiBudget = { interventionsFiredThisRun: 0, tokensSpentOnInterventions: 0 };
    const perBudget: OuterRiBudget = { interventionsFiredThisRun: 0, tokensSpentOnInterventions: 0 };

    const totResult = await Effect.runPromise(
      scoreOuterPass({
        services: makeServices(totCapture),
        taskId: "tot-task",
        taskDescription: "solve",
        strategy: "tree-of-thought",
        kernelType: "tree-of-thought",
        modelId: "local-7b",
        temperature: 0.4,
        steps: [],
        iteration: 1,
        maxIterations: 3,
        totalTokens: 50,
        thought: "branch thought",
        entropyHistory: [],
        riBudget: totBudget,
        errorSite: "test/tot",
      }),
    );

    const perResult = await Effect.runPromise(
      scoreReflectionAndDispatch({
        services: makeServices(perCapture),
        input: {
          taskId: "per-task",
          taskDescription: "solve",
          modelId: "local-7b",
          temperature: 0.4,
          availableTools: [],
          harnessPipeline: undefined,
        },
        steps: [],
        plan: makePlan(),
        refinement: 1,
        maxRefinements: 3,
        totalTokens: 50,
        reflectionContent: "reflection thought",
        entropyHistory: [],
        riBudget: perBudget,
      }),
    );

    // Parity: both strategies load real calibration, emit the exact same EventBus tags,
    // trigger early-stop, and accumulate the exact same RI budget.
    expect(totCapture.modelIds).toEqual(["local-7b"]);
    expect(perCapture.modelIds).toEqual(["local-7b"]);
    expect(totCapture.calibrations).toEqual([calibratedThresholds]);
    expect(perCapture.calibrations).toEqual([calibratedThresholds]);
    expect(totCapture.events).toEqual(["EntropyScored", "InterventionDispatched", "InterventionSuppressed"]);
    expect(perCapture.events).toEqual(["EntropyScored", "InterventionDispatched", "InterventionSuppressed"]);
    expect(totResult.earlyStop).toBe(true);
    expect(perResult.earlyStop).toBe(true);
    expect(totBudget).toEqual({ interventionsFiredThisRun: 1, tokensSpentOnInterventions: 12 });
    expect(perBudget).toEqual({ interventionsFiredThisRun: 1, tokensSpentOnInterventions: 12 });
  });

  it("accumulates entropyHistory across consecutive outer-loop depths", async () => {
    const capture = { calibrations: [], histories: [], events: [], modelIds: [] };
    const services = makeServices(capture);
    const budget: OuterRiBudget = { interventionsFiredThisRun: 0, tokensSpentOnInterventions: 0 };

    const first = await Effect.runPromise(
      scoreOuterPass({
        services,
        taskId: "tot-task",
        taskDescription: "solve",
        strategy: "tree-of-thought",
        kernelType: "tree-of-thought",
        modelId: "local-7b",
        temperature: 0,
        steps: [],
        iteration: 1,
        maxIterations: 3,
        totalTokens: 10,
        thought: "depth 1",
        entropyHistory: [],
        riBudget: budget,
        errorSite: "test/tot",
      }),
    );

    const second = await Effect.runPromise(
      scoreOuterPass({
        services,
        taskId: "tot-task",
        taskDescription: "solve",
        strategy: "tree-of-thought",
        kernelType: "tree-of-thought",
        modelId: "local-7b",
        temperature: 0,
        steps: [],
        iteration: 2,
        maxIterations: 3,
        totalTokens: 20,
        thought: "depth 2",
        entropyHistory: first.entropyHistory,
        riBudget: budget,
        errorSite: "test/tot",
      }),
    );

    expect(capture.histories).toEqual([1, 2]);
    expect(second.entropyHistory).toHaveLength(2);
  });

  it("falls back to conservative uncalibrated defaults when getCalibration fails", async () => {
    const seenCalibrations: OuterCalibration[] = [];
    const entropySensor: Partial<SensorType> = {
      score: () => Effect.succeed({ composite: 0.4, trajectory, sources: {} }) as ReturnType<SensorType["score"]>,
      getCalibration: () => Effect.fail("calibration store unavailable" as never),
    };
    const reactiveController: Partial<ControllerType> = {
      evaluate: (req: Parameters<ControllerType["evaluate"]>[0]) =>
        Effect.sync(() => {
          seenCalibrations.push(req.calibration);
          return [];
        }) as ReturnType<ControllerType["evaluate"]>,
    };
    const services = makeStrategyServices({
      entropySensor: Option.some(entropySensor as SensorType),
      reactiveController: Option.some(reactiveController as ControllerType),
    });

    const r = await Effect.runPromise(
      scoreOuterPass({
        services,
        taskId: "t",
        taskDescription: "d",
        strategy: "tree-of-thought",
        kernelType: "tree-of-thought",
        modelId: "m",
        temperature: 0,
        steps: [],
        iteration: 1,
        maxIterations: 3,
        totalTokens: 0,
        thought: "thought",
        entropyHistory: [],
        riBudget: { interventionsFiredThisRun: 0, tokensSpentOnInterventions: 0 },
        errorSite: "test/tot",
      }),
    );

    expect(r.earlyStop).toBe(false);
    expect(seenCalibrations).toEqual([
      { highEntropyThreshold: 0.8, convergenceThreshold: 0.4, calibrated: false, sampleCount: 0 },
    ]);
  });

  it("supports accumulateHistory: false and publishEvents: false for ToT BFS depth parity", async () => {
    const capture = { calibrations: [], histories: [], events: [], modelIds: [] };
    const services = makeServices(capture);
    const budget: OuterRiBudget = { interventionsFiredThisRun: 0, tokensSpentOnInterventions: 0 };

    const first = await Effect.runPromise(
      scoreOuterPass({
        services,
        taskId: "tot-task",
        taskDescription: "solve",
        strategy: "tree-of-thought",
        kernelType: "tree-of-thought",
        modelId: "local-7b",
        temperature: 0,
        steps: [],
        iteration: 1,
        maxIterations: 3,
        totalTokens: 10,
        thought: "depth 1",
        entropyHistory: [],
        riBudget: budget,
        errorSite: "test/tot",
        accumulateHistory: false,
        publishEvents: false,
      }),
    );

    await Effect.runPromise(
      scoreOuterPass({
        services,
        taskId: "tot-task",
        taskDescription: "solve",
        strategy: "tree-of-thought",
        kernelType: "tree-of-thought",
        modelId: "local-7b",
        temperature: 0,
        steps: [],
        iteration: 2,
        maxIterations: 3,
        totalTokens: 20,
        thought: "depth 2",
        entropyHistory: first.entropyHistory,
        riBudget: budget,
        errorSite: "test/tot",
        accumulateHistory: false,
        publishEvents: false,
      }),
    );

    // Real calibration is still loaded, controller receives single-entry history per depth,
    // and EventBus stays quiet so BFS depth indices do not inflate trace iterations.
    expect(capture.modelIds).toEqual(["local-7b", "local-7b"]);
    expect(capture.histories).toEqual([1, 1]);
    expect(capture.events).toEqual([]);
  });
});
