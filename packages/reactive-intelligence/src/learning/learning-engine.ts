import { Context, Effect, Layer } from "effect";
import type { CalibrationStore } from "../calibration/calibration-store.js";
import { computeCalibration } from "../calibration/conformal.js";
import type { SkillFragment } from "../telemetry/types.js";
import {
  shouldSynthesizeSkill,
  extractSkillFragment,
  skillFragmentToProceduralEntry,
} from "./skill-synthesis.js";
import { banditReward, updateArm } from "./bandit.js";
import type { BanditStore } from "./bandit-store.js";
import { classifyTaskCategory } from "./task-classifier.js";
import { emitLoadBearingFailure, errorTag } from "@reactive-agents/core";

export type RunCompletedData = {
  readonly modelId: string;
  readonly provider?: string;  // used by test guard
  readonly taskDescription: string;
  readonly strategy: string;
  readonly outcome: "success" | "partial" | "failure";
  readonly entropyHistory: readonly {
    composite: number;
    trajectory: { shape: string };
  }[];
  readonly totalTokens: number;
  readonly durationMs: number;
  readonly temperature: number;
  readonly maxIterations: number;
  readonly toolFilteringMode?: "adaptive" | "static" | "none";
  readonly requiredToolsCount?: number;
  readonly memoryTier?: string;
  readonly semanticLines?: number;
  readonly episodicLines?: number;
  readonly consolidationEnabled?: boolean;
  readonly strategySwitchingEnabled?: boolean;
  readonly adaptiveEnabled?: boolean;
  // Local enrichment (Living Intelligence System)
  readonly thoughtTokenCounts?: readonly number[];
  readonly thoughtToActionRatio?: number;
  readonly uncertaintyMarkerCount?: number;
  readonly selfCorrectionCount?: number;
  readonly toolCallSequence?: readonly string[];
  readonly toolRetryCount?: number;
  readonly toolResultCompressionRatios?: readonly number[];
  readonly toolErrorCategories?: readonly ("schema" | "network" | "timeout" | "empty" | "permission")[];
  readonly memoryHitCount?: number;
  readonly memoryReferencedCount?: number;
  readonly memoryUtilizationRate?: number;
  readonly tokensBySection?: {
    systemPrompt: number;
    history: number;
    toolResults: number;
    currentTurn: number;
    skillContent: number;
  };
  readonly peakContextUtilization?: number;
  readonly skillsActivated?: readonly string[];
  readonly skillActivationIterations?: readonly number[];
  readonly postActivationEntropyDeltas?: readonly number[];
  readonly convergenceIteration?: number | null;
};

export type LearningResult = {
  readonly calibrationUpdated: boolean;
  readonly banditUpdated: boolean;
  readonly skillSynthesized: boolean;
  readonly skillFragment?: SkillFragment;
  readonly taskCategory: string;
};

export type SkillStore = {
  readonly store: (entry: unknown) => Effect.Effect<unknown, unknown>;
};

/** Options controlling `LearningEngineServiceLive` behavior. */
export type LearningEngineOptions = {
  /** Whether to synthesize and persist skills from high-signal completed runs. Default `false` (opt-in until Lift-Rule / P1 transfer receipt passes). */
  readonly skillSynthesis?: boolean;
};

export class LearningEngineService extends Context.Tag(
  "LearningEngineService",
)<
  LearningEngineService,
  {
    readonly onRunCompleted: (
      data: RunCompletedData,
    ) => Effect.Effect<LearningResult, never>;
  }
>() {}

export const LearningEngineServiceLive = (
  calibrationStore: CalibrationStore,
  banditStore: BanditStore,
  skillStore?: SkillStore,
  options?: LearningEngineOptions,
): Layer.Layer<LearningEngineService> => {
  const skillSynthesisEnabled = options?.skillSynthesis === true;

  return Layer.succeed(LearningEngineService, {
    onRunCompleted: (data) =>
      Effect.gen(function* () {
        // Guard: skip all learning for test provider runs
        const isTestProvider = data.modelId === "test" || data.modelId.startsWith("test-") || data.provider === "test";
        if (isTestProvider) {
          return {
            calibrationUpdated: false,
            banditUpdated: false,
            skillSynthesized: false,
            taskCategory: "test",
          };
        }

        const taskCategory = classifyTaskCategory(data.taskDescription);
        const composites = data.entropyHistory.map((e) => e.composite);
        const meanEntropy =
          composites.length > 0
            ? composites.reduce((s, v) => s + v, 0) / composites.length
            : 0.5;

        // 1. Update calibration
        let calibrationUpdated = false;
        if (composites.length > 0) {
          const existing = calibrationStore.load(data.modelId);
          const allScores = [
            ...(existing?.calibrationScores ?? []),
            meanEntropy,
          ];
          const calibration = computeCalibration(data.modelId, allScores);
          calibrationStore.save(calibration);
          calibrationUpdated = true;
        }

        // 2. Update bandit arm. The reward is the run's outcome, not its
        // entropy: a confident failure must not count as a win.
        const contextBucket = `${data.modelId}:${taskCategory}`;
        updateArm(contextBucket, data.strategy, banditReward(data.outcome), banditStore);
        const banditUpdated = true;

        // 3. Check for skill synthesis (skipped when `learning.skillSynthesis === false`)
        let skillSynthesized = false;
        let skillFragment: SkillFragment | undefined;
        if (skillSynthesisEnabled) {
          const calibration = calibrationStore.load(data.modelId);
          // Use calibrated threshold only when conformal calibration has enough
          // samples (sampleCount ≥ 20). With fewer samples, `computeCalibration`
          // returns `highEntropyThreshold: 0` + `calibrated: false`, which would
          // make `?? 0.8` collapse to `0` (since `??` only coalesces null/undef)
          // and block skill synthesis indefinitely. Fall back to 0.8 default.
          const threshold =
            calibration?.calibrated && calibration.highEntropyThreshold > 0
              ? calibration.highEntropyThreshold
              : 0.8;
          skillSynthesized = shouldSynthesizeSkill({
            entropyHistory: data.entropyHistory,
            outcome: data.outcome,
            highEntropyThreshold: threshold,
          });

          // 4. Extract and persist skill fragment when synthesis qualifies
          if (skillSynthesized) {
            skillFragment = extractSkillFragment({
              strategy: data.strategy,
              temperature: data.temperature,
              maxIterations: data.maxIterations,
              toolFilteringMode: data.toolFilteringMode ?? "none",
              requiredToolsCount: data.requiredToolsCount ?? 0,
              memoryTier: data.memoryTier ?? "basic",
              semanticLines: data.semanticLines ?? 0,
              episodicLines: data.episodicLines ?? 0,
              consolidationEnabled: data.consolidationEnabled ?? false,
              strategySwitchingEnabled: data.strategySwitchingEnabled ?? false,
              adaptiveEnabled: data.adaptiveEnabled ?? false,
              entropyHistory: data.entropyHistory,
            });

            if (skillStore) {
              const entry = skillFragmentToProceduralEntry({
                fragment: skillFragment,
                agentId: "system",
                taskCategory,
                modelId: data.modelId,
              });
              // HS-109 / R11 — skill persistence is load-bearing. Routes
              // through the canonical `emitLoadBearingFailure` primitive
              // (HS-cleanup-3) which guarantees console.warn + logWarning +
              // typed ErrorSwallowed event in one call. Trace consumers grep
              // on `e.tag === "LoadBearingFailure:skill-persistence"`.
              yield* Effect.catchAll(skillStore.store(entry), (err) =>
                emitLoadBearingFailure({
                  capability: "skill-persistence",
                  site: "reactive-intelligence/src/learning/learning-engine.ts:165",
                  tag: errorTag(err),
                  entityId: entry.name,
                  message: err instanceof Error ? err.message : String(err),
                }),
              );
            }
          }
        }

        return {
          calibrationUpdated,
          banditUpdated,
          skillSynthesized,
          skillFragment,
          taskCategory,
        };
      }),
  });
};
