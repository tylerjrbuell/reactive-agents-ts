// File: src/strategies/direct.ts
//
// Single-shot LLM call (or 1-3 capped iterations) expressed as a thin
// pass-policy preset over `executeReactive`. Preserves `DirectInput` and
// `executeDirect` exports and exact single-turn behavior while eliminating
// duplicated kernel-input, capability-resolution, and substrate plumbing.
import type { Effect } from "effect";
import { LLMService } from "@reactive-agents/llm-provider";
import type { ResultCompressionConfig } from "@reactive-agents/tools";
import type { ContextProfile } from "../context/context-profile.js";
import { ExecutionError, IterationLimitError } from "../errors/errors.js";
import type { ToolSchema } from "../kernel/capabilities/attend/tool-formatting.js";
import type { JudgedReasoningResult } from "../kernel/capabilities/sense/finalize-result.js";
import type { RunEnvelope } from "../kernel/envelope/run-envelope.js";
import type { KernelMessage, SkillsContext } from "../kernel/state/kernel-state.js";
import type { ReasoningConfig } from "../types/config.js";
import { resolveStrategyIterationCap } from "./budget/iteration-cap.js";
import { executeReactive } from "./reactive.js";

// ── DirectInput ───────────────────────────────────────────────────────────────

export interface DirectInput {
  readonly taskDescription: string;
  readonly taskType: string;
  readonly memoryContext: string;
  /** Tool schemas (optional — direct strategy can call tools but typically
   *  used for chat where tools are absent or minimal). */
  readonly availableToolSchemas?: readonly ToolSchema[];
  readonly availableTools: readonly string[];
  readonly config: ReasoningConfig;
  readonly contextProfile?: Partial<ContextProfile>;
  readonly providerName?: string;
  readonly systemPrompt?: string;
  readonly taskId?: string;
  readonly resultCompression?: ResultCompressionConfig;
  readonly agentId?: string;
  readonly sessionId?: string;
  /** Cap on iterations. Defaults to 1 (true single-turn); with tools registered,
   *  defaults to 3 (call, observe, answer). Maximum 3 — anything more should
   *  use reactive strategy. */
  readonly maxIterations?: 1 | 2 | 3;
  readonly skillsContext?: SkillsContext;
  readonly initialMessages?: readonly KernelMessage[];
  readonly modelId?: string;
  readonly taskCategory?: string;
  readonly temperature?: number;
  readonly environmentContext?: Readonly<Record<string, string>>;
  /** Pre-resolved model calibration — drives steering channel selection,
   *  Layer 1 builder length pruning, oracle nudge aggression. */
  readonly calibration?: import("@reactive-agents/llm-provider").ModelCalibration;
  readonly harnessPipeline?: import("@reactive-agents/core").HarnessPipeline;
  /** Budget limits (HS-128 / Audit G-A). Threaded to KernelInput.budgetLimits. */
  readonly budgetLimits?: import("../kernel/capabilities/decide/arbitrator.js").BudgetLimits;
}

/** Direct's default budget when tools are registered: call, observe, answer. */
const DIRECT_TOOL_ITERATIONS = 3;

// ── executeDirect ─────────────────────────────────────────────────────────────

/**
 * Direct strategy — single-shot LLM call (or 1-3 capped iterations) via the
 * shared `executeReactive` pass-policy preset.
 */
export const executeDirect = (
  input: DirectInput,
): Effect.Effect<
  JudgedReasoningResult,
  ExecutionError | IterationLimitError,
  LLMService | RunEnvelope
> => {
  const hasTools = input.availableTools.length > 0 || (input.availableToolSchemas?.length ?? 0) > 0;
  const requestedMax =
    input.maxIterations ??
    resolveStrategyIterationCap(input.config, {
      strategyDefault: hasTools ? DIRECT_TOOL_ITERATIONS : 1,
    });
  const maxIter = Math.min(Math.max(requestedMax, 1), 3);

  return executeReactive(input, {
    strategy: "direct",
    taskIdDefault: "direct",
    kernelPass: "direct:main",
    phase: "direct:kernel",
    logSite: "reasoning/src/strategies/direct.ts:emitLog",
    maxIterationsOverride: maxIter,
    runIterationBudget: resolveStrategyIterationCap(input.config),
    disableKernelExtras: true,
  });
};
