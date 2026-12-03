/**
 * Local Learning + Record Outcome blocks.
 *
 * Owns: LearningEngineService.onRunCompleted() call (calibration/bandit/skill
 * synthesis), procedural memory store of synthesized skill fragments, and the
 * applied-skill outcome record + entropy-improved re-store path, and the
 * SkillStore usage-stats update for every skill the run used
 * (skill-outcomes.ts).
 *
 * Lifted from execution-engine.ts post-W23-6a-8 (2358-LOC checkpoint).
 */
import { Effect } from "effect";
import type { ExecutionContext, ReactiveAgentsConfig } from "../../types.js";
import { DEFAULT_MAX_ITERATIONS } from "../../run-defaults.js";
import type { Task } from "@reactive-agents/core";
import type { LearningResult } from "@reactive-agents/reactive-intelligence";
import { ProceduralMemoryService, MemoryIdSchema } from "@reactive-agents/memory";
import { LearningEngineService, skillFragmentToProceduralEntry } from "@reactive-agents/reactive-intelligence";
import { emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import { extractTaskText, toRiWireOutcome, type RunOutcomeClass } from "../util.js";
import { SkillStoreService } from "@reactive-agents/memory";
import { skillFragmentToSkillRecord } from "@reactive-agents/reactive-intelligence";
import { withRunProvenance } from "../memory-provenance.js";
import { recordSkillOutcomes, usedSkillNames } from "./skill-outcomes.js";

// ─── Types ────────────────────────────────────────────────────────────────────

/** Full shape of a single entropy log entry (matches execution-engine.ts). */
type EntropyLogEntry = {
  readonly iteration: number;
  readonly composite: number;
  readonly sources: {
    readonly token: number | null;
    readonly structural: number;
    readonly semantic: number | null;
    readonly behavioral: number;
    readonly contextPressure: number;
  };
  readonly trajectory: {
    readonly derivative: number;
    readonly shape: string;
    readonly momentum: number;
  };
  readonly confidence: "high" | "medium" | "low";
};

// ─── Deps interface ───────────────────────────────────────────────────────────

export interface LocalLearningDeps {
  readonly ctx: ExecutionContext;
  readonly task: Task;
  readonly config: ReactiveAgentsConfig;
  /**
   * The run's outcome class (`PreparedDebrief.runOutcome`): the same verdict
   * the debrief records, runtime vetoes included. Undefined = the run is
   * paused and has not ended, so nothing is learned or recorded.
   */
  readonly runOutcome: RunOutcomeClass | undefined;
  readonly entropyLog: readonly EntropyLogEntry[];
  readonly executionDurationMs: number;
}

// ─── Main export ──────────────────────────────────────────────────────────────

export const runLocalLearning = (
  deps: LocalLearningDeps,
): Effect.Effect<void, never> => {
  const { ctx, task, config, runOutcome, entropyLog, executionDurationMs } = deps;

  return Effect.gen(function* () {
    // A paused run has not ended: learn nothing; the resumed run records its outcome.
    if (runOutcome === undefined) return;

    // Scoped variable to pass LearningResult from the RI block to the outcome block.
    // ctx.metadata is observable agent context — never use it as a private scratchpad.
    let lastLearningResult: LearningResult | undefined;

    // ── Local Learning: update calibration, bandit, and skill store ──
    // An abstained run is not fed to the learning engine: its bandit reward is
    // the run outcome, and the wire outcome folds `abstained` into `failure`,
    // so an honest abstention would count as a loss for the strategy. The
    // engine input has no bandit-only switch, so the whole update is skipped
    // (an abstained run also adds no calibration sample).
    if (config.enableReactiveIntelligence && entropyLog.length > 0 && runOutcome !== "abstained") {
      yield* Effect.serviceOption(
        LearningEngineService,
      ).pipe(
        Effect.flatMap((opt) => {
          if (opt._tag !== "Some") return Effect.void;
          return Effect.gen(function* () {
            const modelId = String(ctx.selectedModel ?? config.defaultModel ?? "unknown");
            const learningResult = yield* opt.value.onRunCompleted({
              modelId,
              taskDescription: extractTaskText(task.input),
              strategy: ctx.selectedStrategy ?? "reactive",
              outcome: toRiWireOutcome(runOutcome),
              entropyHistory: entropyLog,
              totalTokens: ctx.tokensUsed,
              durationMs: executionDurationMs,
              temperature: (config as { temperature?: number }).temperature ?? 0.7,
              maxIterations: config.maxIterations ?? DEFAULT_MAX_ITERATIONS,
              provider: String(ctx.provider ?? config.provider ?? "unknown"),
              skillsActivated: (ctx.metadata.resolvedSkills as ReadonlyArray<{ name?: string; confidence?: string }> | undefined)?.filter((s) => s.confidence === "expert").flatMap((s) => (s.name === undefined ? [] : [s.name])) ?? [],
              convergenceIteration: entropyLog.length > 0
                ? entropyLog.findIndex((e) => e.trajectory?.shape === "converging")
                : null,
              toolCallSequence: (ctx.metadata as { toolCallSequence?: readonly string[] }).toolCallSequence ?? [],
            });

            // Pass learning result to the outcome block via a scoped variable.
            lastLearningResult = learningResult;

            // Persist synthesized skill fragment to procedural memory AND skill store
            if (learningResult?.skillSynthesized && learningResult?.skillFragment) {
              const entry = yield* withRunProvenance(skillFragmentToProceduralEntry({
                fragment: learningResult.skillFragment,
                agentId: config.agentId,
                taskCategory: learningResult.taskCategory,
                modelId,
              }), { taskId: String(task.id) });
              yield* Effect.serviceOption(ProceduralMemoryService).pipe(
                Effect.flatMap((svcOpt) => {
                  if (svcOpt._tag !== "Some") return Effect.void;
                  return svcOpt.value.store(entry).pipe(
                    Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/local-learning.ts:store-skill-fragment", tag: errorTag(err) })),
                  );
                }),
                Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/local-learning.ts:service-option-skill-fragment", tag: errorTag(err) })),
              );

              // Dual-store: also persist as SkillRecord to SkillStoreService so
              // SkillResolverService can load it on the next session.
              const skillRecord = skillFragmentToSkillRecord({
                fragment: learningResult.skillFragment,
                agentId: config.agentId,
                taskCategory: learningResult.taskCategory,
                modelId,
              });
              yield* Effect.serviceOption(SkillStoreService).pipe(
                Effect.flatMap((svcOpt) => {
                  if (svcOpt._tag !== "Some") return Effect.void;
                  return svcOpt.value.store(skillRecord).pipe(
                    Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/local-learning.ts:store-skill-record", tag: errorTag(err) })),
                  );
                }),
                Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/local-learning.ts:service-option-skill-record", tag: errorTag(err) })),
              );
            }
          });
        }),
        Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/local-learning.ts:learning-engine-run-completed", tag: errorTag(err) })),
      );
    }

    // ── Record outcome for applied skill ──
    {
      const appliedSkillId = ctx.metadata.appliedSkillId;
      if (appliedSkillId) {
        // Feeds `recordOutcome(skillId, skillOutcome !== "failure")` below, so a
        // misclassification here directly reinforces (or penalizes) a stored
        // skill. Before `deriveRunOutcome` centralized this, an abstained run
        // landed on "success" and CREDITED the skill that led the agent to
        // decline. See DEBT-REGISTER §3 (2026-07-23). Until 2026-11-11 this
        // lane also missed runtime vetoes (a run the runtime failed after the
        // kernel finished credited its skill); it now reads the run's one
        // outcome, `runOutcome`.
        const skillOutcome = runOutcome;

        // An honest abstention neither credits nor penalizes the skill: the
        // agent declined, so the skill's own success rate has no new evidence.
        if (skillOutcome !== "abstained") yield* Effect.serviceOption(ProceduralMemoryService).pipe(
          Effect.flatMap((svcOpt) => {
            if (svcOpt._tag !== "Some") return Effect.void;
            return Effect.gen(function* () {
              // Change 2: record outcome (success rate update)
              yield* svcOpt.value.recordOutcome(MemoryIdSchema.make(appliedSkillId), skillOutcome !== "failure").pipe(
                Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/local-learning.ts:record-outcome", tag: errorTag(err) })),
              );

              // Change 3: re-store improved fragment when entropy improved on a full success
              if (config.enableReactiveIntelligence) {
                const learningResultRef = lastLearningResult;
                const appliedSkillMeanEntropy = ctx.metadata.appliedSkillMeanEntropy;
                if (
                  skillOutcome === "success" &&
                  learningResultRef?.skillSynthesized &&
                  learningResultRef?.skillFragment != null &&
                  typeof appliedSkillMeanEntropy === "number" &&
                  learningResultRef.skillFragment.meanComposite < appliedSkillMeanEntropy
                ) {
                  const modelId = String(ctx.selectedModel ?? config.defaultModel ?? "unknown");
                  const entry = yield* withRunProvenance(skillFragmentToProceduralEntry({
                    fragment: learningResultRef.skillFragment,
                    agentId: config.agentId,
                    taskCategory: learningResultRef.taskCategory,
                    modelId,
                  }), { taskId: String(task.id) });
                  yield* svcOpt.value.store(entry).pipe(
                    Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/local-learning.ts:re-store-improved-fragment", tag: errorTag(err) })),
                  );
                }
              }
            });
          }),
          Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/local-learning.ts:record-outcome-service-option", tag: errorTag(err) })),
        );
      }
    }

    // ── Living skills: usage stats for every SkillStore skill this run used ──
    yield* recordSkillOutcomes({
      agentId: config.agentId,
      taskId: String(task.id),
      skillNames: usedSkillNames(ctx.metadata),
      runOutcome,
    });
  });
};
