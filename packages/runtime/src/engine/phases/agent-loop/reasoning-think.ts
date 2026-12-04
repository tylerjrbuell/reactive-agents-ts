/**
 * Reasoning-path THINK phase: assembles memory context (self-improvement
 * read-back, task-context injection, session resumption from debrief + plan),
 * builds the strategy execution request, dispatches to ReasoningService, and
 * normalizes the result with strategy-fallback handling.
 *
 * Body of the `guardedPhase(ctx, "think", ...)` callback inside the reasoning
 * branch of the agent-loop. Extracted from `execution-engine.ts:1126-1325`
 * (W23 step 6a-4) to shrink the engine module without changing behavior.
 *
 * Behavior preserved verbatim — error sites use semantic anchors at the
 * actual module path for telemetry accuracy.
 */
import { describeStrategyCause } from "../../strategy-failure.js";
import { Effect, FiberRef } from "effect";
import { emitErrorSwallowed, emitLoadBearingFailure, errorMessage, errorTag } from "@reactive-agents/core";
import { approvalDecisionSlot, getRunSlot, interactionResponseSlot, resumeStateSlot } from "@reactive-agents/core/internal/run-scope";
import type { MessageContent, Task } from "@reactive-agents/core";
import { taskOriginalContent } from "../../../agent/task-input.js";
import type { ModelCalibration } from "@reactive-agents/llm-provider";
import { classifyTask, deserializeKernelState } from "@reactive-agents/reasoning";
import { buildRunEnvelopeFromConfig } from "../../run-envelope-config.js";
import { registeredApprovalTools } from "../../registered-approval-tools.js";
import { readPosture, readTodoSeed } from "../../../chat/todo-seed.js";
import { adoptedPlan, readPlanExec, readPlanOnly } from "../../../agent/plan-executor.js";
import { readPlanFindings } from "../../../chat/plan-findings.js";
import { readEnvironmentUpdate } from "../../../chat/environment-snapshot.js";
import { runEnvironmentContext } from "../../workspace-context.js";

import { RUN_LEDGER_METADATA_KEY, seedRunLedger } from "../../run-ledger-scope.js";
import { addedRunKernelTurns } from "../../run-kernel-turns.js";
import { DebriefStoreService, PlanStoreService } from "@reactive-agents/memory";
import { resolveSynthesisConfigForStrategy } from "../../../synthesis-resolve.js";
import type { ExecutionContext, ReactiveAgentsConfig } from "../../../types.js";
import type { ObsLike } from "../../runtime-context.js";
import { asThinkContext, getSelectedModelName } from "./think-context.js";
import { asExecutionContextEffect } from "./as-execution-context-effect.js";
import {
  briefResolvedSkillsFromMetadata,
  extractIntentText,
  extractTaskText,
  normalizeReasoningResult,
  typedCurrentTurnText,
  type ExecutionReasoningResult,
} from "../../util.js";
import type { ReasoningServiceLike } from "../../types-reasoning.js";
import { resolveAdaptiveModelPool } from "../adaptive-model-pool.js";
import {
  appendStrategySwitches,
  captureStrategySwitch,
  STRATEGY_SWITCHED_TO_KEY,
  STRATEGY_SWITCHES_KEY,
} from "./strategy-switch-capture.js";
import { skillsContextFromMetadata } from "../../bootstrap/skill-activatable.js";
import { calibrationRequestFields } from "./setup/calibration.js";

type ReasoningExecuteRequest = Parameters<ReasoningServiceLike["execute"]>[0];
type ToolSchemaShape =NonNullable<ReasoningExecuteRequest["availableToolSchemas"]>[number];

/**
 * Append cross-run experience tips to the memory context, capped + tier-aware.
 * Pure. Tight cap on `local` (small context budget); a touch wider elsewhere.
 * No-op when there are no tips — preserves the prior prompt byte-for-byte.
 *
 * Wires the previously-severed loop: `experienceTips` are produced in bootstrap
 * (skill-postprocess) — tier-aware, confidence≥0.5, occurrences≥2 — but were
 * written to metadata and never injected. Exported for unit testing.
 */
export function appendExperienceTips(
  memCtx: string,
  tips: readonly string[] | undefined,
  tier: string | undefined,
): string {
  if (!tips || tips.length === 0) return memCtx;
  const cap = tier === "local" ? 1 : 3;
  const shown = tips.slice(0, cap);
  if (shown.length === 0) return memCtx;
  return `${memCtx}\n\n--- Learned from prior runs ---\n${shown.map((t) => `- ${t}`).join("\n")}`;
}

export interface ReasoningThinkDeps {
  readonly config: ReactiveAgentsConfig;
  readonly task: Task;
  readonly reasoningService: ReasoningServiceLike;
  readonly availableToolNames: readonly string[];
  readonly availableToolSchemas: readonly ToolSchemaShape[];
  readonly allToolSchemas: readonly ToolSchemaShape[];
  readonly effectiveAllowedTools: readonly string[];
  readonly effectiveRequiredTools: readonly string[] | undefined;
  readonly effectiveRequiredToolQuantities: Readonly<Record<string, number>> | undefined;
  readonly classifiedRelevantTools: readonly string[] | undefined;
  readonly taskCategory: string;
  readonly resolvedCalibration: ModelCalibration | undefined;
  readonly obs: ObsLike | null;
}

export const runReasoningThink = (
  c: ExecutionContext,
  deps: ReasoningThinkDeps,
): Effect.Effect<ExecutionContext, never> => {
  const {
    config,
    task,
    reasoningService,
    availableToolNames,
    availableToolSchemas,
    allToolSchemas,
    effectiveAllowedTools,
    effectiveRequiredTools,
    effectiveRequiredToolQuantities,
    classifiedRelevantTools,
    taskCategory,
    resolvedCalibration,
    obs,
  } = deps;

  return asExecutionContextEffect(Effect.gen(function* () {
    // ── Self-improvement read-back: surface prior strategy outcomes ──
    let memCtx = String(asThinkContext(c).memoryContext?.semanticContext ?? "");
    // Skills are extracted as a SEPARATE channel — they are procedural
    // instructions, not memory. Previously they were prepended to memCtx,
    // which fenced them as "untrusted reference material, NOT instructions"
    // via fenceRecalledMemory(). Now they flow through skillsContext to the
    // system prompt's own labeled skills section, plus the skills
    // activate-skill may load (skill-activatable.ts).
    const skillsContext = skillsContextFromMetadata(c.metadata);
    // Episodic rows from bootstrap must reach the LLM — previously only
    // strategy-outcome/reflexion (with enableSelfImprovement) were injected,
    // so default logEpisode "task-completed" lines were invisible (e.g. gateway
    // follow-ups after a Signal heartbeat).
    {
      const episodes = asThinkContext(c).memoryContext?.recentEpisodes;
      if (episodes && episodes.length > 0) {
        const cap = 15;
        const maxLine = 600;
        const lines: string[] = [];
        for (const e of episodes.slice(0, cap)) {
          const meta = e.metadata ?? {};
          const et = e.eventType ?? "episodic";
          let line: string;
          if (
            config.enableSelfImprovement &&
            (et === "strategy-outcome" || et === "reflexion-critique")
          ) {
            const success = meta.success ? "✓" : "✗";
            const strategy = meta.strategy ?? "unknown";
            line = `[${success} ${strategy}] ${e.content ?? ""}`;
          } else {
            let body = String(e.content ?? "").replace(/\s+/g, " ").trim();
            if (body.length > maxLine) body = `${body.slice(0, maxLine)}…`;
            line = `[${et}] ${body}`;
          }
          lines.push(line);
        }
        if (lines.length > 0) {
          memCtx = `${memCtx}\n\n--- Recent episodic memory ---\n${lines.join("\n")}`;
        }
      }
    }

    // ── Experience tips (cross-run, confidence-filtered) — wire the severed loop ──
    // `experienceTips` are computed in bootstrap (skill-postprocess.ts, gated on
    // enableExperienceLearning: tier-aware query, confidence≥0.5 + occurrences≥2)
    // but were NEVER injected — written to metadata and discarded. Inject them
    // capped + tier-aware (see appendExperienceTips).
    memCtx = appendExperienceTips(
      memCtx,
      (c.metadata as { experienceTips?: readonly string[] } | undefined)?.experienceTips,
      config.contextProfile?.tier,
    );

    // ── Task context injection ──
    if (config.taskContext && Object.keys(config.taskContext).length > 0) {
      const lines = Object.entries(config.taskContext)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n");
      memCtx = `--- Task Context ---\n${lines}\n\n${memCtx}`;
    }

    // ── Session resumption: surface prior debrief + active plan ──
    {
      const debriefOpt = yield* Effect.serviceOption(DebriefStoreService)
        .pipe(Effect.catchAll(() => Effect.succeed({ _tag: "None" as const })));
      if (debriefOpt._tag === "Some") {
        const recentDebriefs = yield* debriefOpt.value.listByAgent(config.agentId, 1)
          .pipe(Effect.catchAll(() => Effect.succeed([])));
        if (recentDebriefs.length > 0) {
          const last = recentDebriefs[0];
          const ageHours = (Date.now() - last.createdAt) / 3_600_000;
          if (ageHours < 72) {
            const lines: string[] = [
              `Last run (${Math.round(ageHours)}h ago): ${last.debrief.outcome}`,
              last.debrief.summary,
            ];
            if (last.debrief.lessonsLearned?.length > 0) {
              lines.push(`Lessons: ${last.debrief.lessonsLearned.join("; ")}`);
            }
            if (last.debrief.errorsEncountered?.length > 0) {
              lines.push(`Prior errors: ${last.debrief.errorsEncountered.join("; ")}`);
            }
            memCtx = `${memCtx}\n\n--- Prior Session ---\n${lines.join("\n")}`;
          }
        }
      }

      const planOpt = yield* Effect.serviceOption(PlanStoreService)
        .pipe(Effect.catchAll(() => Effect.succeed({ _tag: "None" as const })));
      if (planOpt._tag === "Some") {
        const recentPlans = yield* planOpt.value.getRecentPlans(config.agentId, 1)
          .pipe(Effect.catchAll(() => Effect.succeed([])));
        if (recentPlans.length > 0) {
          const last = recentPlans[0];
          if (last.status === "active") {
            const pending = last.steps.filter(
              (s) => s.status === "pending" || s.status === "in_progress",
            );
            if (pending.length > 0) {
              const stepsText = pending
                .map((s) => `  - [${s.status}] ${s.title}`)
                .join("\n");
              memCtx = `${memCtx}\n\n--- Incomplete Plan (resume if relevant) ---\nGoal: ${last.goal}\n${stepsText}`;
            }
          }
        }
      }
    }

    let result: ExecutionReasoningResult;
    // Build initial messages — seed the conversation thread with the task.
    // (Prior chat history is folded into the task text as a labeled reference
    // block by ReactiveAgent.run/runStream — gateway-style — to keep the native
    // FC tool thread clean. It is NOT seeded as separate assistant turns here.)
    // Multimodal: when the task carries non-text parts the seed message is built
    // from them (agent/task-input.ts); text-only stays a plain string.
    const initialMessages: readonly { readonly role: "user" | "assistant"; readonly content: MessageContent }[] = [
      { role: "user", content: taskOriginalContent(task.input, extractTaskText(task.input)) },
    ];
    const effectiveStrategyName = c.selectedStrategy ?? "reactive";
    const effectiveStrategy =
      effectiveStrategyName as NonNullable<ReasoningExecuteRequest["strategy"]>;

    // HS-cleanup-2: classify ONCE per agent run at the engine layer; thread
    // through `taskClassification` so every downstream consumer (adaptive
    // heuristic, ToT cost gate, future capabilities) reads from a single
    // canonical snapshot instead of re-classifying the same task string.
    const taskClassification = classifyTask(extractIntentText(task.input, task.metadata));

    // Durable resume (Phase C): when ReactiveAgent.resume(runId) bound the run
    // slot resumeStateSlot to a serialized checkpoint, deserialize it here and forward
    // it as `resumeState` so the kernel continues from the restored state instead
    // of a fresh seed. Null on every normal run (zero cost).
    //
    // deserializeKernelState throws a typed KernelCodecError (not Effect.fail —
    // it's a pure sync codec called from many non-Effect contexts, see
    // kernel-codec.ts) on a corrupt/foreign checkpoint payload. Wrapped in
    // Effect.try + catchAll so a bad row in the durable-run store degrades to a
    // fresh run instead of crashing this Effect.gen as an unrecoverable defect —
    // the resume request silently not being honored is itself a load-bearing
    // failure (the user asked to continue a specific run), so it's surfaced via
    // emitLoadBearingFailure rather than the quieter emitErrorSwallowed.
    const resumeJson = yield* getRunSlot(resumeStateSlot);
    const resumeState = resumeJson
      ? yield* Effect.try({
          // The restored state runs under THIS run's task id, so the kernel's
          // events carry the same id as AgentStarted/AgentCompleted. A resume
          // already runs under the checkpoint's id (no change); a fork is a new
          // run with its own id.
          try: () => ({ ...deserializeKernelState(resumeJson), taskId: String(c.taskId) }),
          // Preserve the underlying KernelCodecError (rather than Effect's
          // generic UnknownException wrapper) so errorTag() below reports
          // the real tag/message for triage.
          catch: (err) => err,
        }).pipe(
          Effect.catchAll((err) =>
            emitLoadBearingFailure({
              capability: "durable-resume",
              site: "runtime/src/engine/phases/agent-loop/reasoning-think.ts:resume-deserialize",
              tag: errorTag(err),
              message: errorMessage(err),
            }).pipe(Effect.as(undefined)),
          ),
        )
      : undefined;

    // Durable HITL (Phase D): a human's approval decision threaded in on a resumed
    // run (run slot approvalDecisionSlot, bound by approveRun/denyRun). Forwarded to the
    // runner, which applies it at the gate instead of re-thinking. Null on normal
    // runs (zero cost).
    const approvalDecision = (yield* getRunSlot(approvalDecisionSlot)) ?? undefined;

    // Agentic-UI interaction rail (Task 10): a human's response to a paused
    // request_user_input, threaded in on a resumed run (run slot
    // interactionResponseSlot, bound by respondToInteraction). Forwarded to the runner, which injects the
    // value + re-thinks. Null on normal runs (zero cost). Mirrors approvalDecision.
    const interactionResponse = (yield* getRunSlot(interactionResponseSlot)) ?? undefined;

    // G2: the run's strong-tier model (what runs today) — also the `modelId`
    // threaded to the kernel below.
    const resolvedModelId = String(
      getSelectedModelName(asThinkContext(c).selectedModel) ?? config.defaultModel ?? "",
    );
    // G2 purpose→tier pool. `undefined` unless the run is adaptive AND has a
    // configured routable multi-model pool → then the reasoning-service arms the
    // ambient CurrentModelRouting FiberRef. Reuses the cost capability rail.
    const modelRoutingPool = resolveAdaptiveModelPool({
      adaptiveHarness: config.adaptiveHarness,
      modelRouting: config.modelRouting,
      provider: config.provider,
      strongModel: resolvedModelId,
      estimatedPromptTokens: Math.ceil(
        (extractTaskText(task.input).length + (config.systemPrompt?.length ?? 0)) / 4,
      ),
    });

    // `.withTools({ workspaceContext: true })`: the run's workspace rides the
    // `Environment:` block. Off: `config.environmentContext` passes through unchanged.
    const environmentContext = yield* runEnvironmentContext(
      config.environmentContext as Record<string, string> | undefined,
    );
    const currentTurnText = typedCurrentTurnText(task.metadata);
    // The caller's plan, when the selected strategy adopts it (blueprint / plan-execute-reflect; `plan-executor.ts`).
    const suppliedPlan = adoptedPlan(readPlanExec(task), effectiveStrategyName);
    const executeRequest: ReasoningExecuteRequest = {
      taskDescription: extractTaskText(task.input),
      // Producer-typed current turn (no inlined history); KernelInput.currentTurnText. Absent ⇒ marker parsing.
      ...(currentTurnText !== undefined ? { currentTurnText } : {}),
      taskType: task.type,
      taskClassification,
      memoryContext: memCtx,
      availableTools: availableToolNames,
      availableToolSchemas,
      allToolSchemas,
      strategy: effectiveStrategy,
      ...(suppliedPlan !== undefined ? { plan: suppliedPlan } : {}),
      // `agent.plan({ strategy })`: the strategy's planner only; the plan returns in `metadata.extensions.plan`.
      ...(readPlanOnly(task) !== undefined ? { planOnly: true } : {}),
      contextProfile: c.maxIterations !== undefined
        ? { ...(config.contextProfile ?? {}), maxIterations: c.maxIterations }
        : config.contextProfile,
      providerName: String(config.provider ?? ""),
      systemPrompt: config.systemPrompt,
      taskId: c.taskId,
      resultCompression: config.resultCompression,
      agentId: config.agentId,
      sessionId: c.taskId,
      requiredTools: effectiveRequiredTools,
      requiredToolQuantities: effectiveRequiredToolQuantities,
      // Classifier output ONLY. Explicitly opted-in builtins used to be unioned
      // in here; they now ride `builtinFloorTools` below. Same visibility
      // guarantee, but `relevantTools` no longer claims a classifier spoke when
      // none did — which is what `hasClassification` keys off in think.ts.
      relevantTools: classifiedRelevantTools,
      // Explicitly opted-in builtins (withTools({builtins:[...]})) are
      // consumer intent — a visibility FLOOR the kernel's lazy-disclosure prune
      // (RA_LAZY_TOOLS visible set = required + relevant + floor + used + meta)
      // never hides. Regression 2026-07-07 (rw-9/rw-7): a minimal requiredTools
      // grounding set of ["file-read"] plus an empty weak-tier classification
      // left file-write invisible — the model could not write prices.md / test
      // files at all (3/3 cells, was 100% when the wider requiredTools floor
      // incidentally protected it). `builtins: true` (opt-in to everything)
      // deliberately does not flood the floor.
      builtinFloorTools: Array.isArray(config.builtins) ? config.builtins : undefined,
      // User caps only (`.withTools({ maxCallsPerTool })`); the runtime derives none.
      maxCallsPerTool: config.maxCallsPerTool,
      maxRequiredToolRetries: config.requiredTools?.maxRetries,
      strategySwitching: config.strategySwitching,
      modelId: resolvedModelId,
      taskCategory,
      // GH temp-threading (Wave-4): COMMAND-FIRST precedence:
      // `config.temperature ?? config.contextProfile?.temperature`. The old
      // line forwarded ONLY the context-profile value, silently dropping the
      // commanded `.withModel({temperature})` on the same config; think.ts:339
      // (`input.temperature ?? profile.temperature ?? 0.7`) then ALWAYS stamped
      // a nonzero tier/profile value, shadowing every adapter's
      // `request.temperature ?? defaultTemperature` (Wave-4 "temp 0" captures
      // actually sampled at 0.5/0.3). `??` preserves an explicit 0. Unset both
      // => undefined => tier-profile fallback at think.ts:339 (no behavior
      // change for callers who never command a temperature).
      temperature: (config.temperature ?? config.contextProfile?.temperature) as
        | number
        | undefined,
      environmentContext,
      allowedTools: effectiveAllowedTools.length > 0 ? effectiveAllowedTools : undefined,
      metaTools: config.metaTools,
      briefResolvedSkills: briefResolvedSkillsFromMetadata(
        c.metadata as Record<string, unknown>,
      ),
      skillsContext,
      initialMessages,
      resumeState,
      // Cascade Task 5: the HITL rails (approvalDecision / interactionResponse /
      // approvalPolicy) are no longer forwarded as execute params — they ride
      // the `envelope` built below, which is the single carrier the strategies
      // read from.
      synthesisConfig: resolveSynthesisConfigForStrategy(
        config.reasoningOptions,
        effectiveStrategyName,
        config.synthesisConfig,
      ),
      observationSummary: config.reasoningOptions?.observationSummary,
      auditRationale: config.reasoningOptions?.auditRationale,
      ...calibrationRequestFields(config, resolvedCalibration),
      verifier: config.verifier,
      harnessPipeline: config.harnessPipeline,
      // Issue #128 / North Star v5.0 Pillar 6 — declarative budget caps for
      // the Arbitrator pre-intent guard. Threaded through
      // `ReactiveAgentsConfig.budgetLimits` from the builder's
      // `.withBudget()`. The reasoning-service execute params shape does NOT
      // currently declare this field (kernel-warden follow-up required to add
      // `budgetLimits` to ReactiveInput + populate `kernelInput.budgetLimits`
      // in `strategies/reactive.ts`); the field is forwarded here so that
      // plumb arrives intact as soon as the reasoning leg lands.
      budgetLimits: config.budgetLimits,
      // Cascade Task 5: `.withGrounding()` / `.withFabricationGuard()` /
      // `.withStallPolicy()` / `.withContract()` are no longer forwarded as
      // execute params either — same reason, same carrier (see `envelope`).
      // Long-horizon guard profile. Propagated from `.withLongHorizon()`. The
      // reasoning strategy forwards this to `KernelRunOptions.horizonProfile`.
      horizonProfile: config.horizonProfile,
      // Opt-in todo guidance (V5), default off. Reaches KernelInput.checklistGuidance.
      checklistGuidance: config.checklistGuidance,
      // Adaptive harness / policy compiler. Propagated from `.withAdaptiveHarness()`.
      // The reasoning strategy forwards this to `KernelRunOptions.adaptiveHarness`.
      adaptiveHarness: config.adaptiveHarness,
      // G2 purpose→tier model pool (undefined unless adaptive + routable pool).
      // The reasoning-service arms the ambient CurrentModelRouting FiberRef when
      // this is present, so the gateway routes gathering→cheap, synthesis→strong.
      modelRoutingPool,
      // Run-wide cross-cutting envelope (cascade design 2026-07-22) — as of
      // Task 5 the ONLY carrier for these seven fields. The per-field forwards
      // that used to sit alongside it are gone; strategies read the envelope.
      // Built through the ONE config→envelope mapper (review I3): the three
      // runtime builders used to re-enumerate this by hand, which is the
      // cascade's own defect class at N=3. This is the TERMINAL pass of the
      // run, so it carries no `auxiliaryPass` — judgment bites here.
      envelope: buildRunEnvelopeFromConfig(config, {
        approvalDecision,
        interactionResponse,
        // A strategy that adopts the supplied plan seeds its own checklist from it; the seed would add every row twice.
        initialAdvisory: suppliedPlan === undefined ? readTodoSeed(task) : undefined,
        planFindings: readPlanFindings(task),
        environmentUpdate: readEnvironmentUpdate(task),
        posture: readPosture(task),
        runTask: extractTaskText(task.input),
        // Tools registered after build (MCP, sub-agent tools) that need approval.
        gatedTools: yield* registeredApprovalTools(config),
      }),
    };

    const strategyEffect = reasoningService.execute(executeRequest);
    // The kernel's mid-run switch target (reporting only — see strategy-switch-capture.ts).
    const { exit: strategyOutcome, switchedTo, switches } = yield* captureStrategySwitch(String(c.taskId), strategyEffect);
    if (strategyOutcome._tag === "Success") {
      const normalizedResult = normalizeReasoningResult(strategyOutcome.value);
      if (!normalizedResult && obs) {
        yield* obs.info(
          `[engine] WARN: normalizeReasoningResult returned null — strategyFallback triggered. ` +
          `classify.required=${effectiveRequiredTools?.join(",") ?? "(none)"}`
        ).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/phases/agent-loop/reasoning-think.ts:normalize-null-warn", tag: errorTag(err) })));
      }
      // A fallback result carries its message on `error`, never `output`: the
      // harness writes no text into output (owner decision 2026-11-10), and
      // failure-cause.ts publishes `error` as TaskResult.error.
      result = normalizedResult ?? {
        output: "",
        error: "Strategy returned an invalid result shape",
        status: "error",
        steps: [],
        metadata: { cost: 0, tokensUsed: 0, stepsCount: 0, strategyFallback: true },
      };
    } else {
      const strategyError = strategyOutcome.cause;
      if (obs) {
        yield* obs.info(`⚠ Strategy failed, using fallback: ${String(strategyError)}`).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/phases/agent-loop/reasoning-think.ts:strategy-failed-info", tag: errorTag(err) })));
        yield* obs.info(
          `[engine] WARN: strategy failed — strategyFallback triggered. ` +
          `classify.required=${effectiveRequiredTools?.join(",") ?? "(none)"}. ` +
          `error=${String(strategyError)}`
        ).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/phases/agent-loop/reasoning-think.ts:strategy-fallback-warn", tag: errorTag(err) })));
      }
      result = {
        output: "",
        error: describeStrategyCause(effectiveStrategyName, strategyError),
        status: "error",
        steps: [],
        metadata: { cost: 0, tokensUsed: 0, stepsCount: 0, strategyFallback: true },
      };
    }
    // Prefer result.metadata.selectedStrategy (set by adaptive to show actual sub-strategy)
    // over result.strategy (which stays "adaptive" for API compatibility).
    const activeStrategy =
      result.metadata?.selectedStrategy ??
      result.strategy ??
      c.selectedStrategy;

    return {
      ...c,
      selectedStrategy: activeStrategy,
      cost: c.cost + (result.metadata.cost ?? 0),
      tokensUsed:
        c.tokensUsed + (result.metadata.tokensUsed ?? 0),
      metadata: {
        ...c.metadata,
        // Per pass: a later pass that did not switch clears an earlier target.
        [STRATEGY_SWITCHED_TO_KEY]: switchedTo,
        // The history accumulates across passes: every switch happened.
        [STRATEGY_SWITCHES_KEY]: appendStrategySwitches(c.metadata, switches),
        lastResponse: String(result.output ?? ""),
        isComplete: result.status === "completed",
        reasoningResult: result,
        stepsCount: result.metadata.stepsCount,
        reasoningSteps: result.steps ?? [],
        // Forwards the strategy's full (uncompressed) tool-result store —
        // see reactive.ts's extraMetadata.scratchpad and buildEvidenceCorpusFromSteps.
        ...(result.metadata.scratchpad !== undefined
          ? { scratchpad: result.metadata.scratchpad }
          : {}),
        // Wave C.2 — this is the run's PRIMARY pass, so its ledger seeds the
        // run-scoped one that the auxiliary passes then merge into. Without a
        // run-scoped home each later pass would overwrite `reasoningResult` and
        // take this ledger with it.
        [RUN_LEDGER_METADATA_KEY]: seedRunLedger(result),
        // The run's kernel turn count starts at this pass (run-kernel-turns.ts).
        ...addedRunKernelTurns(c.metadata, result, { resumed: resumeState !== undefined }),
      },
    };
  }));
};
