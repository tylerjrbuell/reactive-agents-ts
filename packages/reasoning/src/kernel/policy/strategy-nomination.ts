// File: src/kernel/policy/strategy-nomination.ts
//
// The dispatch-time half of Phase 7 (Strategy→Policy), owned by the Policy
// Compiler module.
//
// Why it lives here: `scripts/check-policy-compiler.sh` enforces that
// `compileHarnessPlan` / `applyExplicitOverrides` / `recompileOnAssessment` are
// called ONLY from `kernel/policy/` (plus two grandfathered loop seams). Phase 7
// originally called `compileHarnessPlan` from `services/strategy-selection.ts`,
// which violated that invariant — and the script went red the moment Phase 7
// landed. Nobody noticed, because nothing executed the script (wiring audit
// 2026-07-09). The plan compile now lives behind this policy-owned seam, and
// `strategy-selection.ts` consumes a nominated strategy rather than reaching for
// the compiler itself.
//
// Note on horizon: this compile derives horizon from `classifyTask(task)
// .horizon.horizon`, and `compileRunContract` derives it from
// `classifyTaskHorizon(task)`. Both bottom out in the SAME `classifyTaskHorizon`
// function, so the dispatch-time nomination and the run-start contract agree by
// construction. They are two calls, not two sources of truth.
//
// DAG law: pure. Same inputs → same nomination. No mutation, no ledger, no I/O.

import type { ModelTier } from "../../context/context-profile.js";
import type { ModelCalibration } from "@reactive-agents/llm-provider";
import type { ContextProfile } from "../../context/context-profile.js";
import {
  classifyTask,
  type TaskClassification,
} from "../capabilities/comprehend/task-classification.js";
import { compileHarnessPlan, type HarnessPlan, type PlanStrategy } from "./harness-plan.js";

/** The fields the dispatch-time nomination reads. */
export interface StrategyNominationInputs {
  readonly taskDescription: string;
  /** Canonical pre-computed classification, when threaded (HS-cleanup-2). */
  readonly taskClassification?: TaskClassification;
  readonly providerName?: string;
  readonly contextProfile?: Partial<ContextProfile>;
  readonly calibration?: ModelCalibration;
}

/** Inputs for adaptive pre-run strategy nomination backed by `compileHarnessPlan`. */
export interface AdaptiveNominationInputs extends StrategyNominationInputs {
  readonly availableTools: readonly string[];
}

/** Provenance of an adaptive nomination decision. */
export type AdaptiveNominationSource =
  | "local-tier"
  | "compiled"
  | "heuristic"
  | "ambiguous";

/** Result of consulting the single policy compiler for adaptive routing. */
export interface AdaptiveNomination {
  /** Nominated plan strategy, or `null` when ambiguous (caller may invoke LLM classifier). */
  readonly strategy: PlanStrategy | null;
  /** The underlying compiled {@link HarnessPlan} this decision rests on. */
  readonly plan: HarnessPlan;
  /** Which rule produced `strategy`. */
  readonly source: AdaptiveNominationSource;
}

/**
 * Resolve the dispatch-time model tier the SAME way runner.ts does when it
 * compiles its own guard plan: an explicit `contextProfile.tier` wins, else
 * Ollama defaults to "local" and everything else to "mid".
 */
function dispatchTier(inputs: StrategyNominationInputs): ModelTier {
  return (
    inputs.contextProfile?.tier ?? (inputs.providerName === "ollama" ? "local" : "mid")
  );
}

/**
 * Compile the full {@link HarnessPlan} for dispatch-time routing. Pure.
 */
function compileDispatchPlan(inputs: StrategyNominationInputs): {
  readonly classification: TaskClassification;
  readonly plan: HarnessPlan;
} {
  const classification = inputs.taskClassification ?? classifyTask(inputs.taskDescription);
  const plan = compileHarnessPlan({
    capability: { tier: dispatchTier(inputs) },
    ...(inputs.calibration ? { calibration: inputs.calibration } : {}),
    horizon: classification.horizon?.horizon ?? "short",
    classification,
  });
  return { classification, plan };
}

/**
 * The strategy the compiled plan nominates for this dispatch. Pure.
 * Callers map it onto a registry id (see `PLAN_TO_REGISTRY`).
 */
export function nominatePlanStrategy(inputs: StrategyNominationInputs): PlanStrategy {
  return compileDispatchPlan(inputs).plan.strategy;
}

/**
 * Single policy-owned pre-run router for the `adaptive` meta-strategy.
 * Compiles the run's {@link HarnessPlan} first via `compileHarnessPlan`, then
 * applies the parity-preserving adaptive rules:
 * - Local tier → `"reactive"` (honest default; avoids heavy-strategy cost).
 * - Trivial complexity (confidence ≥ 0.7) → `"reactive"` (compiled `"direct"`).
 * - Deterministic static-gen / plan / exploration / critique patterns.
 * - Ambiguous → `null` (caller may run its LLM classifier fallback).
 *
 * Pure — same inputs always yield the same decision.
 */
export function nominateAdaptiveStrategy(
  inputs: AdaptiveNominationInputs,
): AdaptiveNomination {
  const { classification, plan } = compileDispatchPlan(inputs);

  if (inputs.contextProfile?.tier === "local") {
    return { strategy: "reactive", plan, source: "local-tier" };
  }

  // Cost-class gate: trivial high-confidence tasks always route to reactive.
  if (
    classification.complexity.complexity === "trivial" &&
    classification.complexity.confidence >= 0.7
  ) {
    return { strategy: "reactive", plan, source: "compiled" };
  }

  const task = inputs.taskDescription.toLowerCase();
  const hasTools = inputs.availableTools.length > 0;
  const wordCount = task.split(/\s+/).length;

  // Short tasks with no tools → reactive (Q&A, simple lookup).
  if (wordCount <= 15 && !hasTools) {
    return { strategy: "reactive", plan, source: "heuristic" };
  }

  // Static, decomposable local artifact generation without observation/network I/O.
  const observationDriven =
    /\b(debug|until|retry|investigat|diagnos|based on|depend(s|ing) on|if .* then|explore|find (the )?(cause|bug|root)|troubleshoot|recover|fix (and |then )?(verify|test|check))\b/i.test(task);
  const networkIO = /\b(fetch|https?:|api\b|download|scrape|crawl|web[- ]?search|url)\b/i.test(task);
  const staticGen =
    /\b(generate|create|write|build|scaffold|implement|produce|refactor)\b/i.test(task) &&
    /\b(files?|components?|modules?|classes?|functions?|tests?|endpoints?|schemas?|types?|pipeline|each|multiple|several)\b/i.test(task);
  if (hasTools && staticGen && !observationDriven && !networkIO && wordCount > 8) {
    return { strategy: "blueprint", plan, source: "heuristic" };
  }

  // Plan patterns / numbered lists → plan-execute.
  const planPatterns = /\b(step[- ]by[- ]step|plan|phases?|stages?|pipeline|workflow|sequenc|first .* then|implement .* with .* and)\b/i;
  if (planPatterns.test(task) && wordCount > 10) {
    return { strategy: "plan-execute", plan, source: "heuristic" };
  }
  if (/\b\d+\.\s/.test(task) || /steps?:/i.test(task)) {
    return { strategy: "plan-execute", plan, source: "heuristic" };
  }

  // Knowledge/explanation tasks stay reactive.
  const knowledgePrefix = /^(explain|describe|what (is|are|was|were)|define|how does|tell me about)\b/i;
  const isKnowledgeTask = knowledgePrefix.test(task.trim()) && !hasTools;

  // Exploration/comparison patterns → tree-of-thought.
  const totPatterns = /\b(compare|alternative|explore|brainstorm|creative|different (ways|approach|solution)|pros and cons|trade-?offs?)\b/i;
  if (totPatterns.test(task) && !isKnowledgeTask) {
    return { strategy: "tree-of-thought", plan, source: "heuristic" };
  }

  // Quality/iteration patterns → reflexion.
  const reflexionPatterns = /\b(review|critique|improve|refine|iterate|polish|rewrite|fix (and )?check|self-assess)\b/i;
  if (reflexionPatterns.test(task) && wordCount > 8) {
    return { strategy: "reflexion", plan, source: "heuristic" };
  }

  // Short task with tools → reactive.
  if (wordCount <= 20 && hasTools) {
    return { strategy: "reactive", plan, source: "heuristic" };
  }

  return { strategy: null, plan, source: "ambiguous" };
}
