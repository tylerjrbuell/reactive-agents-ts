/**
 * Shared outer-loop Reactive Intelligence (RI) observer for multi-pass strategies.
 *
 * Unifies the duplicated outer-loop entropy scoring + reactive controller
 * evaluation + dispatcher invocation previously copy-pasted between
 * `plan-execute/reflection-entropy.ts` and `tree-of-thought.ts`.
 *
 * - Loads real `ModelCalibration` thresholds via `entropySensor.getCalibration(modelId)`
 *   when available (falling back to conservative uncalibrated defaults on error
 *   or partial test doubles).
 * - Accumulates `entropyHistory` across outer iterations / BFS depth levels.
 * - Publishes `EntropyScored`, `InterventionDispatched`, and
 *   `InterventionSuppressed` to `EventBus` when present.
 * - Accumulates per-strategy `riBudget` in place so suppression gates trip on
 *   subsequent iterations.
 * - Never fails the run: every optional service call degrades cleanly.
 */
import { Effect } from "effect";
import { emitErrorSwallowed, errorTag, type HarnessPipeline } from "@reactive-agents/core";
import type { StrategyServices } from "../../kernel/utils/service-utils.js";
import type { ReasoningStep } from "../../types/index.js";

/** One scored outer-loop iteration, as the reactive controller consumes it. */
export type OuterEntropyEntry = {
  readonly composite: number;
  readonly trajectory: { readonly shape: string; readonly derivative: number; readonly momentum: number };
};

/** Per-strategy intervention budget, mutated across outer iterations so suppression gates trip. */
export interface OuterRiBudget {
  interventionsFiredThisRun: number;
  tokensSpentOnInterventions: number;
}

/** Calibration thresholds handed to the reactive controller. */
export interface OuterCalibration {
  readonly highEntropyThreshold: number;
  readonly convergenceThreshold: number;
  readonly calibrated: boolean;
  readonly sampleCount: number;
}

/** Conservative defaults used when no calibration is available or lookup fails. */
export const DEFAULT_OUTER_CALIBRATION: OuterCalibration = {
  highEntropyThreshold: 0.8,
  convergenceThreshold: 0.4,
  calibrated: false,
  sampleCount: 0,
};

export interface OuterRiObserverDeps {
  readonly services: StrategyServices;
  readonly taskId: string;
  readonly taskDescription: string;
  readonly strategy: string;
  readonly kernelType: string;
  readonly modelId: string;
  readonly temperature: number;
  readonly harnessPipeline?: HarnessPipeline;
  readonly steps: readonly ReasoningStep[];
  readonly toolsUsed?: ReadonlySet<string>;
  readonly iteration: number;
  readonly maxIterations: number;
  readonly totalTokens: number;
  readonly thought: string;
  readonly entropyHistory: readonly OuterEntropyEntry[];
  /** Mutated in place (W3 FIX-23). */
  readonly riBudget: OuterRiBudget;
  /** Error-swallowed site tag for observability when EventBus publish fails. */
  readonly errorSite: string;
  /**
   * Whether to pass accumulated `entropyHistory` into `reactiveController.evaluate`.
   * Defaults to `true` (plan-execute reflection loop). ToT BFS depths pass `false`
   * so depth-level exploration is not prematurely cut off by the overflow guard.
   */
  readonly accumulateHistory?: boolean;
  /**
   * Whether to publish `EntropyScored` / `InterventionDispatched` /
   * `InterventionSuppressed` on `EventBus`. Defaults to `true`. ToT BFS depths
   * pass `false` so depth indices do not inflate trace `iterations` counts.
   */
  readonly publishEvents?: boolean;
}

export interface OuterRiObserverResult {
  /** True when an applied `early-stop` patch asks the outer loop to break. */
  readonly earlyStop: boolean;
  readonly entropyHistory: readonly OuterEntropyEntry[];
  readonly calibration: OuterCalibration;
}

type SuppressedReason =
  | "below-entropy-threshold"
  | "below-iteration-threshold"
  | "over-budget"
  | "max-fires-exceeded"
  | "mode-advisory"
  | "mode-off"
  | "no-handler";

/**
 * Score one outer-loop thought/reflection, publish RI observability events,
 * evaluate the reactive controller with real calibration thresholds, dispatch
 * interventions against the shared budget, and report whether `early-stop` fired.
 */
export const scoreOuterPass = (
  deps: OuterRiObserverDeps,
): Effect.Effect<OuterRiObserverResult, never> =>
  Effect.gen(function* () {
    const {
      services,
      taskId,
      taskDescription,
      strategy,
      kernelType,
      modelId,
      temperature,
      harnessPipeline,
      steps,
      toolsUsed,
      iteration,
      maxIterations,
      totalTokens,
      thought,
      riBudget,
      errorSite,
      accumulateHistory = true,
      publishEvents = true,
    } = deps;

    let entropyHistory = deps.entropyHistory;
    let earlyStop = false;
    let calibration: OuterCalibration = DEFAULT_OUTER_CALIBRATION;

    if (services.entropySensor._tag !== "Some") {
      return { earlyStop, entropyHistory, calibration };
    }

    const syntheticState = {
      taskId,
      strategy,
      kernelType,
      steps: steps.map((rs) => ({
        type: rs.type,
        ...(rs.content != null ? { content: rs.content } : {}),
      })),
      toolsUsed: new Set(toolsUsed ?? []),
      iteration,
      tokens: totalTokens,
      status: "observing",
      output: null,
      error: null,
      meta: {} as Record<string, unknown>,
    };

    const scoreResult = yield* services.entropySensor.value
      .score({
        thought,
        taskDescription,
        strategy,
        iteration,
        maxIterations,
        modelId,
        temperature,
        kernelState: syntheticState,
      })
      .pipe(Effect.catchAll(() => Effect.succeed(null)));

    if (scoreResult === null) {
      return { earlyStop, entropyHistory, calibration };
    }

    const entry: OuterEntropyEntry = {
      composite: scoreResult.composite,
      trajectory: scoreResult.trajectory,
    };
    entropyHistory = [...entropyHistory, entry];

    const richScore = scoreResult as Record<string, unknown>;
    if (publishEvents && services.eventBus._tag === "Some") {
      yield* services.eventBus.value
        .publish({
          _tag: "EntropyScored",
          taskId,
          iteration,
          composite: scoreResult.composite,
          sources: richScore["sources"],
          trajectory: richScore["trajectory"],
          confidence: richScore["confidence"],
          modelTier: richScore["modelTier"],
          iterationWeight: richScore["iterationWeight"],
          modelId,
        })
        .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: errorSite, tag: errorTag(err) })));
    }

    // Load real model calibration when supported by the sensor.
    if (typeof services.entropySensor.value.getCalibration === "function") {
      const cal = yield* services.entropySensor.value
        .getCalibration(modelId)
        .pipe(Effect.catchAll(() => Effect.succeed(DEFAULT_OUTER_CALIBRATION)));
      calibration = {
        highEntropyThreshold: cal.highEntropyThreshold,
        convergenceThreshold: cal.convergenceThreshold,
        calibrated: cal.calibrated,
        sampleCount: cal.sampleCount,
      };
    }

    if (services.reactiveController._tag !== "Some" || entropyHistory.length === 0) {
      return { earlyStop, entropyHistory, calibration };
    }

    const sources = richScore["sources"] as Record<string, number> | undefined;
    const decisions = yield* services.reactiveController.value
      .evaluate({
        entropyHistory: accumulateHistory ? entropyHistory : [entry],
        iteration,
        maxIterations,
        strategy,
        calibration,
        config: { earlyStop: true, strategySwitch: false },
        behavioralLoopScore: sources?.["behavioral"] ?? 0,
      })
      .pipe(Effect.catchAll(() => Effect.succeed([])));

    if (decisions.length === 0 || services.dispatcher._tag !== "Some") {
      return { earlyStop, entropyHistory, calibration };
    }

    const dispatchContext = {
      iteration,
      entropyScore: {
        composite: scoreResult.composite,
        token: 0,
        structural: sources?.["structural"] ?? 0,
        semantic: sources?.["semantic"] ?? 0,
        behavioral: sources?.["behavioral"] ?? 0,
        contextPressure: sources?.["contextPressure"] ?? 0,
      },
      recentDecisions: decisions as readonly { readonly decision: string; readonly reason: string }[],
      budget: {
        interventionsFiredThisRun: riBudget.interventionsFiredThisRun,
        tokensSpentOnInterventions: riBudget.tokensSpentOnInterventions,
      },
      // GH #127 — bridge applied RI decisions into Compose tags. No-op when absent.
      harnessPipeline,
    };

    const dispatchResult = yield* services.dispatcher.value
      .dispatch(
        decisions as readonly { readonly decision: string; readonly reason: string }[],
        {},
        dispatchContext,
      )
      .pipe(Effect.catchAll(() => Effect.succeed({ appliedPatches: [], skipped: [], totalCost: { tokens: 0, latencyMs: 0 } })));

    // W3 FIX-23: accumulate per-strategy budget so subsequent outer iterations see real counts.
    riBudget.interventionsFiredThisRun += dispatchResult.appliedPatches.length;
    riBudget.tokensSpentOnInterventions += dispatchResult.totalCost.tokens;

    // HS-107: preserve source decisionType for trace analytics.
    for (const { decisionType, patch } of dispatchResult.appliedPatches) {
      if (publishEvents && services.eventBus._tag === "Some") {
        yield* services.eventBus.value
          .publish({
            _tag: "InterventionDispatched",
            taskId,
            iteration,
            decisionType,
            patchKind: patch.kind,
            cost: {
              tokensEstimated: dispatchResult.totalCost.tokens,
              latencyMsEstimated: dispatchResult.totalCost.latencyMs,
            },
            telemetry: {},
          })
          .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: errorSite, tag: errorTag(err) })));
      }
      if (patch.kind === "early-stop") earlyStop = true;
    }

    for (const skipped of dispatchResult.skipped) {
      if (publishEvents && services.eventBus._tag === "Some") {
        yield* services.eventBus.value
          .publish({
            _tag: "InterventionSuppressed",
            taskId,
            iteration,
            decisionType: skipped.decisionType,
            reason: skipped.reason as SuppressedReason,
          })
          .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: errorSite, tag: errorTag(err) })));
      }
    }

    return { earlyStop, entropyHistory, calibration };
  });
