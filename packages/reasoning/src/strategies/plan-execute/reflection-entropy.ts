/**
 * Reflection-iteration entropy scoring + reactive-controller dispatch for the
 * plan-execute strategy.
 *
 * Delegates to the shared outer-loop RI observer (`substrate/outer-ri-observer.ts`)
 * so plan-execute and tree-of-thought share one scoring, calibration, EventBus,
 * and intervention-budget path.
 */
import type { Effect } from "effect";
import type { StrategyServices } from "../../kernel/utils/service-utils.js";
import type { ReasoningStep } from "../../types/index.js";
import type { Plan } from "../../types/plan.js";
import type { PlanExecuteInput } from "../plan-execute.js";
import {
  scoreOuterPass,
  type OuterEntropyEntry,
  type OuterRiBudget,
} from "../substrate/outer-ri-observer.js";

/** One scored reflection iteration, as the reactive controller consumes it. */
export type PEREntropyEntry = OuterEntropyEntry;

/** Per-strategy intervention budget, mutated across refinements so suppression gates trip. */
export type RiBudget = OuterRiBudget;

export interface ReflectionEntropyDeps {
  readonly services: StrategyServices;
  readonly input: Pick<
    PlanExecuteInput,
    "taskId" | "taskDescription" | "modelId" | "temperature" | "availableTools" | "harnessPipeline"
  >;
  readonly steps: readonly ReasoningStep[];
  readonly plan: Plan;
  /** Current refinement index (the iteration label for scoring/events). */
  readonly refinement: number;
  readonly maxRefinements: number;
  readonly totalTokens: number;
  readonly reflectionContent: string;
  readonly entropyHistory: readonly PEREntropyEntry[];
  /** Mutated in place (W3 FIX-23). */
  readonly riBudget: RiBudget;
}

export interface ReflectionEntropyResult {
  /** True when an applied `early-stop` patch asks the loop to break. */
  readonly earlyStop: boolean;
  readonly entropyHistory: readonly PEREntropyEntry[];
}

export const scoreReflectionAndDispatch = (
  deps: ReflectionEntropyDeps,
): Effect.Effect<ReflectionEntropyResult, never> =>
  scoreOuterPass({
    services: deps.services,
    taskId: deps.input.taskId ?? "plan-execute",
    taskDescription: deps.input.taskDescription ?? "",
    strategy: "plan-execute-reflect",
    kernelType: "plan-execute",
    modelId: deps.input.modelId ?? "unknown",
    temperature: deps.input.temperature ?? 0,
    harnessPipeline: deps.input.harnessPipeline,
    steps: deps.steps,
    toolsUsed: new Set(
      deps.plan.steps
        .filter((ps) => ps.status === "completed" && ps.toolName)
        .map((ps) => ps.toolName!),
    ),
    iteration: deps.refinement,
    maxIterations: deps.maxRefinements,
    totalTokens: deps.totalTokens,
    thought: deps.reflectionContent,
    entropyHistory: deps.entropyHistory,
    riBudget: deps.riBudget,
    errorSite: "reasoning/src/strategies/plan-execute/reflection-entropy.ts",
  });
