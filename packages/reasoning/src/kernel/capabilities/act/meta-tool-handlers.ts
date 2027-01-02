/**
 * act/meta-tool-handlers.ts — Inline meta-tool handler registry.
 *
 * Extracted from act.ts (WS-6 Phase 5). The inline meta-tools
 * (brief / pulse / todo / activate-skill) are a self-contained cluster: each is a
 * pure mapping from (tool call + read-only kernel state) to a `MetaToolResult`
 * with no mutation of caller state. They round-trip nothing through
 * ToolService — unlike `recall` / `find`, which are NOT in this registry.
 *
 * `handleActing` owns the gating decision (`input.metaTools?.brief` etc.) and
 * the `makeStep` action/observation wrapping; only the registry lookup +
 * handler bodies live here.
 *
 * Imports are substrate-only (`@reactive-agents/tools`) plus shared state /
 * types — no sibling-capability internal imports.
 */
import { Effect, Ref } from "effect";
import {
  applyTodoChecklistAction,
  type HealingAction,
  currentScratchpadStore,
  buildBriefResponse,
  mergeBriefAvailableSkills,
  type BriefInput,
  buildPulseResponse,
  type PulseInput,
  type ToolCallSpec,
  type ToolCallResult,
} from "@reactive-agents/tools";
import type {
  KernelState,
  KernelContext,
} from "../../../kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../../types/index.js";
import { healBriefArgs, healPulseArgs } from "./meta-tool-arg-healing.js";
import { applyPulseConfig } from "./pulse-config.js";
import { changedCallIds, stageChanges, viewItems, viewOps, type ChecklistRound } from "./checklist-round.js";
import { handleActivateSkillTool } from "./skill-activation.js";
import type { ScratchpadSpills } from "./bound-tool-result.js";
import { isPlanPosture } from "../../policy/run-posture.js";
import { emitPlanTodoChurn, judgePlanTodoCall } from "../../policy/plan-todo-churn.js";
import { maxIterationsOf } from "../../state/max-iterations.js";

/** `healingApplied` rides on the action step's metadata (the healing-trace convention); never in result bytes. */
export type MetaToolResult = {
  readonly content: string;
  readonly success: boolean;
  readonly healingApplied?: readonly HealingAction[];
  /** Overrides the observation's default `preserveOnCompaction` (an activated skill body). */
  readonly preserveOnCompaction?: boolean;
  /** Scratchpad entries the handler's write moved to disk (rides the observation step, context attribution §8). */
  readonly spilled?: ScratchpadSpills;
};

export type MetaToolHandler = (
  tc: ToolCallSpec,
  state: KernelState,
  context: KernelContext,
  allSteps: readonly ReasoningStep[],
  newToolsUsed: Set<string>,
  round: ChecklistRound,
) => Effect.Effect<MetaToolResult, never>;

/**
 * brief — situational awareness snapshot (inline, no ToolService round-trip).
 */
function handleBriefTool(
  tc: ToolCallSpec,
  state: KernelState,
  context: KernelContext,
  _allSteps: readonly ReasoningStep[],
  _newToolsUsed: Set<string>,
): Effect.Effect<MetaToolResult, never> {
  return Effect.gen(function* () {
    const { input } = context;
    const healedArgs = healBriefArgs(tc.arguments);
    const liveStore = yield* Ref.get(yield* currentScratchpadStore);
    const recallKeys = [...liveStore.keys()];
    const briefInput: BriefInput = {
      section: healedArgs.section,
      availableTools: input.availableToolSchemas ?? [],
      indexedDocuments: input.metaTools?.staticBriefInfo?.indexedDocuments ?? [],
      availableSkills: mergeBriefAvailableSkills(
        input.metaTools?.staticBriefInfo?.availableSkills,
        input.briefResolvedSkills,
      ),
      memoryBootstrap: input.metaTools?.staticBriefInfo?.memoryBootstrap ?? { semanticLines: 0, episodicEntries: 0 },
      recallKeys,
      tokens: state.tokens,
      tokenBudget: context.profile.maxTokens ?? 8000,
      entropy: state.meta.entropy?.latest,
      controllerDecisionLog: state.controllerDecisionLog,
      iterationCount: state.iteration,
    };
    const briefContent = buildBriefResponse(briefInput);
    return {
      content: briefContent,
      success: true,
      ...(healedArgs.healing.length > 0 ? { healingApplied: healedArgs.healing } : {}),
    };
  });
}

/**
 * pulse — reactive intelligence introspection (inline, no ToolService round-trip).
 */
function handlePulseTool(
  tc: ToolCallSpec,
  state: KernelState,
  context: KernelContext,
  allSteps: readonly ReasoningStep[],
  newToolsUsed: Set<string>,
): Effect.Effect<MetaToolResult, never> {
  return Effect.gen(function* () {
    const { input } = context;
    const healedArgs = healPulseArgs(tc.arguments);
    const pulseInput: PulseInput = {
      question: healedArgs.question,
      entropy: state.meta.entropy?.latest as PulseInput["entropy"],
      controllerDecisionLog: state.controllerDecisionLog,
      steps: allSteps as ReasoningStep[],
      iteration: state.iteration,
      maxIterations: maxIterationsOf(state.meta),
      tokens: state.tokens,
      tokenBudget: context.profile.maxTokens ?? 8000,
      task: input.task,
      allToolSchemas: input.allToolSchemas ?? input.availableToolSchemas ?? [],
      toolsUsed: newToolsUsed,
      requiredTools: input.requiredTools ?? [],
    };
    const pulseContent = JSON.stringify(
      applyPulseConfig(buildPulseResponse(pulseInput), input.metaTools?.pulseConfig),
      null,
      2,
    );
    return {
      content: pulseContent,
      success: true,
      ...(healedArgs.healing.length > 0 ? { healingApplied: healedArgs.healing } : {}),
    };
  });
}

/**
 * todo — universal task checklist (P6a, 2026-07-07). The list is a fold of
 * `checklist-item` ledger facts: this handler reads the committed facts plus the
 * round's staged changes, applies the action, and STAGES the resulting changes on
 * the round; `handleActing` commits them on every exit path. No global state.
 */
function handleTodoTool(
  tc: ToolCallSpec,
  state: KernelState,
  context: KernelContext,
  allSteps: readonly ReasoningStep[],
  _newToolsUsed: Set<string>,
  round: ChecklistRound,
): Effect.Effect<MetaToolResult, never> {
  return Effect.gen(function* () {
    const items = viewItems(round, state.ledger);
    const plan = isPlanPosture(context.input);
    // Plan posture: a recorded plan is not silently appended to with rephrased rows (policy/plan-todo-churn.ts).
    const verdict = plan ? judgePlanTodoCall(tc.arguments ?? {}, items, allSteps.slice(state.steps.length), changedCallIds(round)) : ({ kind: "pass" } as const);
    if (verdict.kind !== "pass") {
      yield* emitPlanTodoChurn({ taskId: state.taskId, iteration: state.iteration, verdict, planSteps: items.length });
    }
    if (verdict.kind === "answer") return { content: verdict.content, success: true };
    const result = applyTodoChecklistAction(
      items,
      verdict.kind === "trim" ? verdict.args : tc.arguments ?? {},
      plan ? "plan" : "execute",
      viewOps(round, state.ledger),
    );
    stageChanges(round, result.changes, tc.id);
    const healing: readonly HealingAction[] | undefined =
      result.healedFrom === undefined
        ? undefined
        : [{ stage: "param-name", from: result.healedFrom, to: result.healedTo ?? result.healedFrom }];
    return {
      content: verdict.kind === "trim" ? `${verdict.note}\n${result.rendered}` : result.rendered,
      success: result.ok,
      ...(healing ? { healingApplied: healing } : {}),
    };
  });
}

// ─── Abstain meta-tool ────────────────────────────────────────────────────────

export const ABSTAIN_TOOL_NAME = "abstain";

/**
 * Terminal intent produced when the model calls `abstain`.
 * Derived from the resolver-result union so the two definitions can never drift.
 */
export type AbstainIntent = Extract<ToolCallResult, { _tag: "abstained" }>;

/** Pure mapping from abstain tool args to the terminal intent. */
export function handleAbstain(args: { reason: string; missing?: string[] }): AbstainIntent {
    return { _tag: "abstained" as const, reason: args.reason, missing: args.missing ?? [] };
}

/**
 * Open registry — new inline meta-tools are a one-line addition.
 * Tools that go through ToolService (recall, find) are NOT in this registry.
 */
export const metaToolRegistry = new Map<string, MetaToolHandler>([
  ["brief", handleBriefTool],
  ["pulse", handlePulseTool],
  ["todo", handleTodoTool],
  ["activate-skill", handleActivateSkillTool],
]);
