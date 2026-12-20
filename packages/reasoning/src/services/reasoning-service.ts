// File: src/services/reasoning-service.ts
import { Context, Effect, FiberRef, Layer } from "effect";
import { rootContext } from "@reactive-agents/core";
import { ensureRunScope } from "@reactive-agents/core/internal/run-scope";
import type {
  ReasoningResult,
  ReasoningStrategy,
} from "../types/index.js";
import type { ReasoningConfig } from "../types/config.js";
import { defaultReasoningConfig } from "../types/config.js";
import { StrategyRegistry, type StrategyFn } from "./strategy-registry.js";
import { selectStrategyName } from "./strategy-selection.js";
import { ExecutionError, type ReasoningErrors } from "../errors/errors.js";
import { canPlanOnly } from "../strategies/planning/plan-only.js";
import type { ContextProfile } from "../context/context-profile.js";
import { LLMService } from "@reactive-agents/llm-provider";
import { ToolService } from "@reactive-agents/tools";
import type { SynthesisConfig } from "../context/synthesis-types.js";
import type { KernelMetaToolsConfig } from "../types/kernel-meta-tools.js";
import { CurrentModelRouting } from "../kernel/llm-gateway.js";
import type { ModelRoutingPool } from "../kernel/policy/purpose-routing.js";
import { RunEnvelope, buildRunEnvelope, withMaxCallsPerTool, withCurrentTurnText, withModelFacet, withRunDefaults, withActionTask } from "../kernel/envelope/run-envelope.js";
import type { RunEnvelopeData } from "../kernel/envelope/run-envelope.js";
import { CurrentRunBudget, makeRunBudgetMeter, withRunBudgetMeter } from "../kernel/run-budget.js";

// ─── Service Tag ───

export class ReasoningService extends Context.Tag("ReasoningService")<
  ReasoningService,
  {
    /**
     * Execute reasoning on a task.
     * If `strategy` is provided, uses that strategy directly.
     * Otherwise uses the configured default strategy.
     */
    readonly execute: (params: {
      readonly taskDescription: string;
      /**
       * Producer-typed current turn (`TaskMetadata.currentTurn`), no inlined
       * history. Folded onto `envelope.rails.currentTurnText`, so every
       * strategy's contract compile and kernel pass prefers it over parsing
       * history markers out of `taskDescription`. Absent ⇒ marker parsing.
       */
      readonly currentTurnText?: string;
      readonly taskType: string;
      readonly memoryContext: string;
      readonly availableTools: readonly string[];
      /** Full tool schemas with parameter info — passed through to strategies */
      readonly availableToolSchemas?: readonly {
        name: string;
        description: string;
        parameters: readonly { name: string; type: string; description: string; required: boolean }[];
      }[];
      /** Full unfiltered tool schemas for completion guard namespace detection */
      readonly allToolSchemas?: readonly {
        name: string;
        description: string;
        parameters: readonly { name: string; type: string; description: string; required: boolean }[];
      }[];
      readonly strategy?: ReasoningStrategy;
      /**
       * A caller-supplied plan (core or strategy shape). Forwarded to the
       * strategy; blueprint and plan-execute-reflect adopt it instead of
       * planning (adaptive routes to plan-execute-reflect when it is set).
       * The final plan returns in `metadata.extensions.plan` (core shape).
       */
      readonly plan?: import("../strategies/planning/input-plan.js").InputPlan;
      /**
       * Plan only: blueprint / plan-execute-reflect stop after the plan (adaptive
       * routes to one of them). No tool runs and nothing is synthesized; the plan
       * (every step pending) returns in `metadata.extensions.plan`, with
       * `metadata.planOnly === true` and `rawTerminatedBy: "plan-only"`.
       * Other strategies have no planner-only mode: `execute` fails with an
       * `ExecutionError` rather than running the task.
       */
      readonly planOnly?: boolean;
      /** Context profile for model-adaptive context engineering */
      readonly contextProfile?: Partial<ContextProfile>;
      /** LLM provider name (e.g. "ollama", "anthropic") — used to auto-derive default
       *  context profile tier when no explicit contextProfile.tier is set. */
      readonly providerName?: string;
      /** Custom system prompt for steering agent behavior */
      readonly systemPrompt?: string;
      readonly taskId?: string;
      readonly resultCompression?: { budget?: number; previewItems?: number; autoStore?: boolean; codeTransform?: boolean };
      readonly agentId?: string;
      readonly sessionId?: string;
      /** Tools that MUST be called before the agent can declare success */
      readonly requiredTools?: readonly string[];
      /** Tools the agent always keeps on the wire (the builtin prune floor) — spread via `...params` into the strategy input. */
      readonly builtinFloorTools?: readonly string[];
      /** Hard whitelist: when set, only these tools may run — spread via `...params` into the strategy input. */
      readonly allowedTools?: readonly string[];
      /** Minimum call counts per required tool — from tool classifier */
      readonly requiredToolQuantities?: Readonly<Record<string, number>>;
      /** Tools identified as relevant/supplementary (LLM-classified) — allowed through the required-tools gate */
      readonly relevantTools?: readonly string[];
      /**
       * Per-tool call caps. Folded onto `envelope.rails.maxCallsPerTool` (caps
       * already on the envelope win), so every strategy enforces them.
       */
      readonly maxCallsPerTool?: Readonly<Record<string, number>>;
      /** Max redirects when required tools are missing (default: 2) */
      readonly maxRequiredToolRetries?: number;
      /** Dynamic strategy switching configuration */
      readonly strategySwitching?: {
        readonly enabled: boolean;
        readonly maxSwitches?: number;
        readonly fallbackStrategy?: string;
      };
      /** Model ID for entropy sensor scoring (e.g. "cogito:14b", "claude-sonnet-4") */
      readonly modelId?: string;
      /** Task category for per-category entropy scoring adjustments */
      readonly taskCategory?: string;
      /** Opt-in long-horizon guard profile (A2) — spread via `...params` into the
       *  strategy input, then forwarded to KernelRunOptions.horizonProfile. */
      readonly horizonProfile?: "long";
      /** Opt-in todo guidance (V5) — spread via `...params` into the strategy
       *  input, then onto `KernelInput.checklistGuidance` in every strategy. */
      readonly checklistGuidance?: import("../kernel/capabilities/reflect/checklist-reminder.js").ChecklistGuidanceOptions;
      /** Opt-in adaptive harness (G1) — spread via `...params` into the strategy
       *  input, then forwarded to KernelRunOptions.adaptiveHarness. */
      readonly adaptiveHarness?: boolean;
      /**
       * G2 purpose→tier model pool. Resolved by the runtime from the existing
       * `.withModelRouting()` config (cost-route capability rail) when the run is
       * adaptive + has a routable multi-model pool. When present (AND
       * `adaptiveHarness`), the reasoning-service sets the ambient
       * `CurrentModelRouting` FiberRef so the gateway routes gathering purposes
       * to the cheap tier and synthesis to the strong tier. Absent → no routing,
       * every request uses the configured model (byte-identical).
       */
      readonly modelRoutingPool?: ModelRoutingPool;
      /** LLM sampling temperature — forwarded to entropy sensor for weight adjustment */
      readonly temperature?: number;
      /** Custom environment context key-value pairs injected into system prompt */
      readonly environmentContext?: Readonly<Record<string, string>>;
      /** Meta-tool configuration and pre-computed static data for brief/pulse/recall/find. */
      readonly metaTools?: KernelMetaToolsConfig;
      /** Runtime-resolved skills merged into `brief` alongside static catalog. */
      readonly briefResolvedSkills?: readonly { readonly name: string; readonly purpose: string }[];
      readonly skillsContext?: import("../kernel/state/kernel-state.js").SkillsContext;
      /** Initial messages to seed the kernel conversation thread (e.g. task as user message). */
      readonly initialMessages?: readonly { readonly role: "user" | "assistant"; readonly content: import("@reactive-agents/core").MessageContent }[];
      /** Durable resume (v0.12.0 Phase C): fully-restored KernelState from a checkpoint;
       *  spread through to the strategy's `resumeState`. */
      readonly resumeState?: import("../kernel/state/kernel-state.js").KernelState;
      readonly synthesisConfig?: SynthesisConfig;
      /** LLM-based observation extraction: true=always, false=never, "auto"=local/mid tiers only */
      readonly observationSummary?: boolean | "auto";
      /** Opt-in rationale auditing — emit a per-tool-call rationale block for debrief logging. Default off (pure decode/token cost, no quality benefit per ablation). */
      readonly auditRationale?: boolean;
      /** Pre-resolved model calibration — drives steering channel and context tuning in the kernel. */
      readonly calibration?: import("@reactive-agents/llm-provider").ModelCalibration;
      /**
       * `"skip"` applies no model calibration on any kernel pass (an explicit
       * `.withCalibration("skip")`); absent or `"auto"` = the shipped one. Like
       * `providerName` and `contextProfile`, it rides `envelope.rails` (the
       * run's model facet) onto every pass of every strategy.
       */
      readonly calibrationMode?: "auto" | "skip";
      /**
       * Custom verifier injected at the terminal §9.0 gate. When set, replaces
       * `defaultVerifier` for both in-loop retry and final-answer verification.
       * Pass `noopVerifier` to bypass the gate entirely (lean harness mode).
       */
      readonly verifier?: import("../kernel/capabilities/verify/verifier.js").Verifier;
      readonly harnessPipeline?: import("@reactive-agents/core").HarnessPipeline;
      /**
       * HS-cleanup-2 (2026-05-23): single canonical pre-execution task
       * classification. Engine computes this once per agent run via
       * `classifyTask(taskDescription)`; strategies READ from this snapshot
       * instead of re-classifying the same task string. Backward-compatible:
       * when absent, strategies fall back to classifying locally.
       */
      readonly taskClassification?: import("../kernel/capabilities/comprehend/task-classification.js").TaskClassification;
      /**
       * Budget limits (HS-128 / Audit G-A / North Star Pillar 6).
       * Propagated through StrategyFn → KernelInput → state.meta.budgetLimits.
       * Arbitrator pre-guard fires `exit-failure terminatedBy='budget_exceeded'`
       * when computed BudgetSignal crosses any declared limit.
       */
      readonly budgetLimits?: import("../kernel/capabilities/decide/arbitrator.js").BudgetLimits;
      /**
       * Run-wide cross-cutting envelope (cascade design 2026-07-22) — the ONE
       * carrier for `taskContract` / `fabricationGuard` / `grounding` (policy)
       * and `stallPolicy` / `approvalPolicy` / `approvalDecision` /
       * `interactionResponse` (rails). Cascade Task 5 deleted all seven as
       * individual execute params: they used to be spread into the strategy
       * input, where five of eight strategies silently dropped them. Absent ⇒
       * a freshly-resolved `buildRunEnvelope()` (Finding 4 fix — no longer the
       * frozen `emptyRunEnvelope` module constant, so a `RA_*` env var set
       * after module load is still honored on this path).
       */
      readonly envelope?: RunEnvelopeData;
    }) => Effect.Effect<ReasoningResult, ReasoningErrors>;

    /** Register a custom strategy function. */
    readonly registerStrategy: (
      name: ReasoningStrategy,
      fn: StrategyFn,
    ) => Effect.Effect<void>;
  }
>() {}

// ─── Live Layer ───
// Requires: StrategyRegistry, LLMService

export const ReasoningServiceLive = (
  config: ReasoningConfig = defaultReasoningConfig,
) =>
  Layer.effect(
    ReasoningService,
    Effect.gen(function* () {
      const registry = yield* StrategyRegistry;
      // Capture LLMService at layer construction time so we can provide
      // it to strategy functions when executing them.
      const llmService = yield* LLMService;
      const llmLayer = Layer.succeed(LLMService, llmService);

      // Capture ToolService optionally — strategies like ReAct need it
      // for tool execution. When not available, strategies degrade gracefully.
      const toolServiceOpt = yield* Effect.serviceOption(ToolService);
      // `Layer`'s ROut position is contravariant, so the loosest type both
      // `llmLayer` alone and the ToolService-merged layer satisfy is the
      // narrower `LLMService` — not the `LLMService | ToolService` union.
      let strategyLayer: Layer.Layer<LLMService, never> = llmLayer;
      if (toolServiceOpt._tag === "Some") {
        strategyLayer = Layer.merge(
          strategyLayer,
          Layer.succeed(ToolService, toolServiceOpt.value),
        );
      }

      return {
        execute: (params) =>
          Effect.gen(function* () {
            // ── Determine which strategy to use (Phase 7: Strategy→Policy) ──
            // Precedence (highest→lowest): config.adaptive.enabled (the runtime
            // sub-strategy PICKER) > explicit params.strategy (.withStrategy)
            // > compiled plan.strategy (NEW, only when params.adaptiveHarness)
            // > config.defaultStrategy. When adaptiveHarness is OFF (default)
            // this reduces to the exact pre-Phase-7 expression — byte-identical.
            // The plan-drive is a PURE dispatch-time compile (DAG law); see
            // strategy-selection.ts for the interaction rationale.
            const strategyName: ReasoningStrategy = selectStrategyName(params, config);
            // Plan-only has no meaning for a strategy without a planner: refuse
            // rather than silently run the task.
            if (params.planOnly === true && !canPlanOnly(strategyName)) {
              return yield* Effect.fail(new ExecutionError({
                strategy: strategyName,
                message: `planOnly needs a strategy with a planner (blueprint, plan-execute-reflect or adaptive); got "${strategyName}".`,
                step: 0,
              }));
            }

            // ── Get strategy function from registry ──
            const strategyFn = yield* registry.get(strategyName);

            // ── Execute strategy, providing LLMService + ToolService ──
            // Ambient run correlation (adaptive-harness wave 1): every LLM
            // exchange under this fiber tree can fall back to this taskId
            // when its call site did not thread request.traceContext.
            // G2 purpose→tier routing: activate the ambient model pool ONLY when
            // the run is adaptive AND the runtime resolved a pool (routable
            // provider + configured multi-model routing). Absent either → the
            // FiberRef default (undefined) stands and every request uses the
            // configured model (byte-identical).
            const routingActive =
              params.adaptiveHarness === true && params.modelRoutingPool !== undefined;
            // THE single production provision site (gate-enforced by
            // check-cross-cutting.sh). Every strategy effect runs with
            // RunEnvelope provided — absent params.envelope, resolve a FRESH
            // envelope via buildRunEnvelope() (Finding 4, harness-control-surface
            // final fix wave). The frozen `emptyRunEnvelope` module constant
            // resolves its `harness` field ONCE at module-import time, so any
            // RA_* environment variable set after that import was silently
            // ignored on this — the actual production — path. buildRunEnvelope()
            // re-resolves per call, matching the pre-cascade behavior where env
            // was always read at call time. A zero-config run still behaves
            // exactly as it did before the cascade — it just re-resolves fresh
            // instead of reusing a stale snapshot.
            const provided = Effect.provideService(
              strategyFn({
                ...params,
                config,
              }),
              RunEnvelope,
              // `maxCallsPerTool` rides the envelope, so every strategy enforces it
              // without forwarding it (kernel gate + direct-dispatch budget). So
              // does the model facet: every kernel pass runs on the run's provider,
              // context profile and calibration mode. The task rides the policy
              // only when the action-grounding arm is on (withActionTask).
              withRunDefaults(
                withModelFacet(
                  withCurrentTurnText(
                    withActionTask(
                      withMaxCallsPerTool(params.envelope ?? buildRunEnvelope(), params.maxCallsPerTool),
                      params.taskDescription,
                    ),
                    params.currentTurnText,
                  ),
                  {
                    ...(params.providerName !== undefined ? { providerName: params.providerName } : {}),
                    ...(params.contextProfile !== undefined ? { contextProfile: params.contextProfile } : {}),
                    ...(params.calibrationMode !== undefined ? { calibrationMode: params.calibrationMode } : {}),
                  },
                ),
                {
                  ...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
                  ...(params.modelId !== undefined ? { modelId: params.modelId } : {}),
                  ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
                  ...(params.synthesisConfig !== undefined ? { synthesisConfig: params.synthesisConfig } : {}),
                },
              ),
            );
            const piped = provided.pipe(
              Effect.provide(strategyLayer),
              routingActive
                ? Effect.locally(CurrentModelRouting, params.modelRoutingPool)
                : (eff) => eff,
              // Per-run state (fresh tool stores, `_tool_result_N` keys, the
              // run's task id for LLM-call correlation) comes from the run
              // scope the runtime entry opened; standalone use opens its own,
              // so runs never share state either way.
              ensureRunScope(() => rootContext(params.taskId ?? `reasoning-${crypto.randomUUID()}`, params.agentId ?? "reasoning")),
            );
            // Issue #231 / DEBT D-2026-10-05-P — arm ONE run-scoped LLM spend
            // meter for this reasoning execution when budget limits are
            // declared. The observable LLM wrapper feeds it on every call path
            // (kernel think turns AND direct plan-execute/reflexion/ToT calls);
            // the kernel runner stores the live reference on state.meta so the
            // pure+sync Arbitrator enforces the limit against cumulative RUN
            // spend, not the per-kernel `state.tokens` that initialKernelState
            // resets. Gated on `budgetLimits` so a run without `.withBudget()`
            // stays byte-identical (no new state.meta field, no wrapper feed).
            //
            // Issue #232 Gap 2 — prefer an already-armed ambient meter (set once
            // per run by the runtime's `ExecutionEngine.execute`). Reusing it
            // makes the meter WHOLE-RUN scoped: the main pass AND every auxiliary
            // pass (verification retry, continuation) feed the same accumulator,
            // and each kernel inherits the run limits via the runner's
            // `runBudgetLimits` seed. Only when NO ambient meter is present (a
            // direct `ReasoningService.execute` call outside the engine — e.g.
            // tests) do we create one from `params.budgetLimits`, preserving the
            // pre-#232 behavior for callers that own their own run.
            const ambientMeter = yield* FiberRef.get(CurrentRunBudget);
            const result = yield* (ambientMeter
              ? piped
              : params.budgetLimits
                ? withRunBudgetMeter(piped, makeRunBudgetMeter(), params.budgetLimits)
                : piped);

            return result;
          }),

        registerStrategy: (name, fn) => registry.register(name, fn),
      };
    }),
  );
