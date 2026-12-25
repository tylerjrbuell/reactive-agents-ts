/**
 * Base runtime + cortex layer + meta-tools + ExecutionEngine resolution.
 *
 * Owns the four-step initialization that produces the foundational
 * runtime layer used by the rest of buildEffect():
 *
 *  1. Resolve `kernelMetaTools` (with harness-skill content) from
 *     the builder's `_metaTools` config.
 *  2. Resolve the optional `cortexReporterLayer` if .withCortex() is set.
 *  3. Call `createRuntime(...)` with ~60 builder-state fields to
 *     produce `baseRuntime`.
 *  4. Resolve `ExecutionEngine` against the base runtime, then
 *     conditionally merge the cortex reporter into `runtimeWithCortex`.
 *
 * Lifted from builder.ts pre-W25 (6,232-LOC checkpoint).
 */

import { harnessSkillInjectable } from "../meta-tools-resolution.js";
import { Effect, Layer } from "effect";
import type { Context } from "effect";
import { createRuntime } from "../../runtime.js";
import type { MCPServerConfig } from "../../runtime.js";
import { RegistrationHarness, HarnessPipeline } from "@reactive-agents/core";
import { defaultUserMemoryPath } from "@reactive-agents/memory";
import { ExecutionEngine } from "../../execution-engine.js";
import { contractForbiddenTools, mergeContractRequiredTools } from "../contract-tool-set.js";
import { builtinsAsList, ownToolNames } from "../builtins-option.js";
import { resolveRequiredToolNames, resolveToolNameList } from "../../tool-name-resolution.js";
import type {
  ContextProfile,
  KernelMetaToolsConfig,
} from "@reactive-agents/reasoning";
import type { ReasoningOptions, CalibrationMode } from "../../types.js";
import type { TestTurn, LLMService } from "@reactive-agents/llm-provider";
import type { ResultCompressionConfig } from "@reactive-agents/tools";
import { builtinTools, shellExecuteTool } from "@reactive-agents/tools";
import { configureApprovalPolicy } from "./approval-autofeed.js";
import type { RunConfigSnapshotFields } from "./run-config-snapshot.js";
import { withCalibrationTiers, type CalibrationOptions } from "../withers/calibration.js";
import type { TelemetryConfig } from "@reactive-agents/observability";
import type {
  ProviderName,
  ToolsOptions,
  MemoryOptions,
  CostTrackingOptions,
  GuardrailsOptions,
  VerificationOptions,
  ObservabilityOptions,
  GatewayOptions,
  ModelRoutingOptions,
  JudgmentBuilderOptions,
} from "../types.js";

/**
 * Resolve the effective calibration setting from the user's explicit choice and
 * whether reasoning is enabled.
 *
 * The gate that P0-9 fixed: calibration auto-enables when reasoning is on and
 * the user hasn't touched `.withCalibration()`, BUT an explicit
 * `.withCalibration("skip")` must be honored — the opt-out is real, not
 * silently rewritten to `"auto"`. `undefined` means "unset" (user never called
 * the wither), which is distinct from an explicit `"skip"`.
 *
 * An explicit skip stays `"skip"` (not collapsed to `undefined`): the engine
 * forwards it as `calibrationMode: "skip"` so the kernel also skips its own
 * adapter lookup. Unset-with-reasoning-off stays `undefined`.
 *
 * @param explicit - The value passed to `.withCalibration()`, or `undefined` if never called.
 * @param enableReasoning - Whether the reasoning kernel is active.
 * @returns The calibration mode to forward to the runtime, or `undefined` when unset and reasoning is off.
 */
export function resolveCalibrationSetting(
  explicit: CalibrationMode | undefined,
  enableReasoning: boolean,
): CalibrationMode | undefined {
  // Any explicit choice ("skip", "auto" or a ModelCalibration object) wins,
  // so an opt-out holds even when reasoning is on.
  if (explicit !== undefined) return explicit;
  // Unset: auto-enable calibration when reasoning is active, otherwise none.
  return enableReasoning ? "auto" : undefined;
}

/**
 * Test-environment isolation for `CalibrationStore` — mirrors the
 * `memoryOptions.dbPath` auto-resolution below in
 * {@link buildBaseRuntimeAndEngine}. `CalibrationStore` (unlike
 * `BanditStore`, which already defaults to `:memory:`) defaults to a REAL
 * disk path (`~/.reactive-agents/calibration.db`). Left unguarded, any test
 * that completes a task with entropy scoring on (the default) writes real
 * rows into the user's live, potentially months-old calibration cache, keyed
 * by whatever `defaultModel` string the test used — and since
 * `EntropySensorService.updateCalibration` accumulates onto whatever scores
 * already exist for that modelId, a test that happens to reuse a real model
 * id can silently corrupt real historical calibration data. (Confirmed via
 * a real incident 2026-08-24: a single `bun test` run injected rows for
 * "test"/"test-model"/"sentinel-model"/"unknown" and appended synthetic
 * scores onto at least one real, months-old model's row.)
 *
 * @param options - The value passed to `.withReactiveIntelligence()`, or `undefined` if never called.
 * @param enableReactiveIntelligence - The resolved `_enableReactiveIntelligence` flag (default `true`).
 * @param provider - The resolved `_provider` field.
 * @param nodeEnv - `process.env.NODE_ENV`, injected for testability.
 * @returns The options to forward to the runtime, with `calibrationDbPath` pinned to `:memory:` under test conditions unless the caller set one explicitly.
 */
export function resolveReactiveIntelligenceOptions(
  options: Partial<import("@reactive-agents/reactive-intelligence").ReactiveIntelligenceConfig> | undefined,
  enableReactiveIntelligence: boolean,
  provider: ProviderName,
  nodeEnv: string | undefined,
): Partial<import("@reactive-agents/reactive-intelligence").ReactiveIntelligenceConfig> | undefined {
  if (!enableReactiveIntelligence) return options;
  if (options?.calibrationDbPath) return options;
  if (provider !== "test" && nodeEnv !== "test") return options;
  return { ...(options ?? {}), calibrationDbPath: ":memory:" };
}

/**
 * Structural view over the builder state fields read by
 * {@link buildBaseRuntimeAndEngine}. The `ReactiveAgentBuilder` class
 * structurally satisfies this interface — call sites cast via
 * `self as unknown as BuilderRuntimeStateView`.
 *
 * Keep field types in sync with the corresponding `_*` declarations on
 * `ReactiveAgentBuilder` in `builder.ts`.
 */
export interface BuilderRuntimeStateView {
  readonly _provider: ProviderName;
  readonly _providerConfig?: import("../../provider-config.js").ProviderConfig;
  readonly _providerExplicit?: boolean;
  /** `.withDocuments()` accumulator — presence turns `find` on by default (its retrieval surface). */
  readonly _documents: ReadonlyArray<unknown>;
  readonly _model?: string;
  /** Ed25519 private JWK from `.withReceiptSigning()` (Arc 1 Task 9) — threaded to the engine config for the streaming receipt-signing path. */
  readonly _receiptSigningKey?: JsonWebKey;
  readonly _thinking?: boolean;
  readonly _thinkingOptions?: import("@reactive-agents/llm-provider").ThinkingOptions;
  readonly _temperature?: number;
  readonly _maxTokens?: number;
  readonly _numCtx?: number;
  readonly _memoryTier: "1" | "2";
  readonly _maxIterations: number | undefined;
  readonly _enableGuardrails: boolean;
  readonly _enableVerification: boolean;
  /** `.withJudgment()` — opts the runtime into a resolvable `JudgmentService`. */
  readonly _enableJudgment: boolean;
  /** Wave 7.1 auto-shadow sink path (present iff auto-shadow activated). */
  readonly _judgmentShadowDbPath?: string;
  readonly _enableCostTracking: boolean;
  readonly _enableAudit: boolean;
  readonly _enableReasoning: boolean;
  readonly _enableTools: boolean;
  readonly _enableObservability: boolean;
  readonly _observabilityOptions: ObservabilityOptions;
  readonly _enablePrompts: boolean;
  readonly _enableKillSwitch: boolean;
  readonly _enableBehavioralContracts: boolean;
  readonly _behavioralContract?: import("@reactive-agents/guardrails").BehavioralContract;
  readonly _policy?: import("../../runtime-policy-layer.js").PolicyOptions;
  readonly _enableSelfImprovement: boolean;
  readonly _testScenario?: TestTurn[];
  readonly _extraLayers?: Layer.Layer<never, unknown, unknown>;
  readonly _llmOverrideLayer?: Layer.Layer<LLMService>;
  readonly _environmentContext?: Record<string, string>;
  readonly _mcpServers: MCPServerConfig[];
  readonly _reasoningOptions?: ReasoningOptions;
  readonly _gatewayOptions?: GatewayOptions;
  readonly _contextProfile?: Partial<ContextProfile>;
  readonly _resultCompression?: ResultCompressionConfig;
  readonly _telemetryConfig?: TelemetryConfig;
  /**
   * Resolved tracing config (`null` = disabled), the same value
   * `composeTracingLayer` wires the recorder with. Read by
   * {@link buildBaseRuntimeAndEngine} to thread `traceDir` into the engine
   * config for W0.5 result→trace linkage.
   */
  readonly _tracingConfig: { readonly dir: string } | null;
  readonly _memoryOptions?: MemoryOptions;
  readonly _guardrailsOptions?: GuardrailsOptions;
  readonly _verificationOptions?: VerificationOptions;
  /** `.withJudgment()` backend/site config. Absent when `.withJudgment()` was never called. */
  readonly _judgmentOptions?: JudgmentBuilderOptions;
  readonly _costTrackingOptions?: CostTrackingOptions;
  readonly _circuitBreakerConfig?:
    | Partial<import("@reactive-agents/llm-provider").CircuitBreakerConfig>
    | false;
  readonly _rateLimiterConfig?: import("@reactive-agents/llm-provider").RateLimiterConfig;
  readonly _requiredToolsConfig?: {
    tools?: readonly string[];
    adaptive?: boolean;
    maxRetries?: number;
  };
  /**
   * Optional TaskContract from {@link ReactiveAgentBuilder.withContract}. Its
   * `kind === "required"` tool names are unioned into the resolved
   * `requiredTools` config at construction (P2b execute-time enforcement) so
   * they reach `KernelInput.requiredTools`.
   */
  readonly _taskContract?: import("@reactive-agents/core").TaskContract;
  readonly _toolsOptions?: ToolsOptions;
  /** `.withAgentTool` entries; their names stay literal in allowed/required lists. */
  readonly _agentTools?: ReadonlyArray<{ readonly name: string }>;
  readonly _enableMemory: boolean;
  readonly _enableExperienceLearning: boolean;
  readonly _enableMemoryConsolidation: boolean;
  readonly _consolidationConfig?: {
    threshold?: number;
    decayFactor?: number;
    pruneThreshold?: number;
  };
  readonly _executionTimeoutMs?: number;
  readonly _ollamaTimeoutMs?: number;
  readonly _retryPolicy?: { maxRetries: number; backoffMs: number };
  readonly _sessionPersist: boolean;
  readonly _sessionMaxAgeDays?: number;
  readonly _skillPersistence?: boolean;
  readonly _debrief?: boolean;
  readonly _loggingConfig?: {
    level?: string;
    format?: string;
    output?: string | WritableStream;
  };
  readonly _enableHealthCheck: boolean;
  readonly _minIterations?: number;
  readonly _taskContext?: Record<string, string>;
  readonly _verificationStep?: { mode: "reflect"; prompt?: string };
  readonly _outputValidator?: (output: string) => {
    valid: boolean;
    feedback?: string;
  };
  readonly _outputValidatorOptions?: { maxRetries?: number };
  readonly _customTermination?: (state: { output: string }) => boolean;
  readonly _enableReactiveIntelligence: boolean;
  readonly _reactiveIntelligenceOptions?: Partial<
    import("@reactive-agents/reactive-intelligence").ReactiveIntelligenceConfig
  >;
  readonly _skillsConfig?: import("../../runtime-skills-layer.js").SkillsOptions;
  readonly _fallbackConfig?: import("../withers/model-reliability.js").FallbackBuilderConfig;
  readonly _pricingRegistry: Record<
    string,
    import("@reactive-agents/llm-provider").PricingRow
  >;
  readonly _calibration?: CalibrationMode;
  readonly _calibrationOptions?: CalibrationOptions;
  readonly _metaTools?: import("../../types.js").MetaToolsConfig | false;
  readonly _cortexUrl: string | null;
  readonly _leanHarness: boolean;
  /**
   * Declarative budget caps forwarded to the Arbitrator pre-intent guard.
   * Set via `.withBudget()`; mirrored into `RuntimeOptions.budgetLimits`.
   */
  readonly _budgetLimits: import("../../builder.js").BudgetLimits | undefined;
  /** Opt-in numeric evidence-grounding config. Absent = off (default). */
  readonly _groundingConfig: import("../types.js").GroundingOptions | undefined;
  /** Fabrication-guard mode. Absent = "block" (always-on default). */
  readonly _fabricationGuard: import("@reactive-agents/reasoning").FabricationGuardMode | undefined;
  /** Stall/no-progress policy override. Absent = sensible defaults. */
  readonly _stallPolicy: import("@reactive-agents/reasoning").StallPolicy | undefined;
  /** Opt-in long-horizon guard profile. false = absolute-count guards (default). */
  readonly _longHorizon: boolean;
  /** Opt-in adaptive harness (Phase 6 / G1). false = no plan compiled (default). */
  readonly _adaptiveHarness: boolean;
  /** Opt-in cost-aware model routing. Absent = off (default). */
  readonly _modelRouting: ModelRoutingOptions | undefined;
  /** Opt-in durable run persistence config. Absent = off (zero overhead, default). */
  readonly _durableRuns: import("../types.js").DurableRunsOptions | undefined;
  /** Opt-in durable HITL approval policy (Phase D). Absent = off (default). */
  readonly _approvalPolicy: import("../types.js").ApprovalPolicyConfig | undefined;
  /** Agentic-UI (Task 11): opt-in agent-initiated user interaction. Threaded into kernel metaTools.userInteraction. */
  readonly _userInteraction: false | import("../withers/horizon-contract.js").UserInteractionOptions;
  /** Registrations collected by `.withHarness()` calls — compiled into a HarnessPipeline. */
  readonly _harnessRegistrations: ReadonlyArray<(harness: import("@reactive-agents/core").Harness) => void>;
}

/** Result bundle returned to the caller of {@link buildBaseRuntimeAndEngine}.
 *
 * The Layer triples are erased to `unknown` because `createRuntime()` is
 * dynamically composed (conditional merges across ~15 optional layers) and
 * currently relies on internal `as any` to flatten the service union —
 * tightening the `ROut/E/RIn` channels to concrete unions is out of scope
 * for W2-A and would require typing `createRuntime` end-to-end first. Using
 * `unknown` (not `any`) keeps consumers honest: every service resolution
 * has to go through an explicit `Effect.provide(...)` or
 * `ManagedRuntime.make(...)` boundary, where the runtime materialises the
 * actual services.
 */
export interface BuildBaseRuntimeResult {
  readonly baseRuntime: Layer.Layer<unknown, unknown, unknown>;
  readonly runtimeWithCortex: Layer.Layer<unknown, unknown, unknown>;
  readonly engine: Context.Tag.Service<typeof ExecutionEngine>;
  readonly kernelMetaTools: KernelMetaToolsConfig | undefined;
}

/** Inputs needed to build the base runtime + engine bundle. */
export interface BuildBaseRuntimeDeps {
  readonly agentId: string;
  /** `.withName()` when set: the run's `AgentStarted.agentDisplayName`. Absent ⇒ the id is shown. */
  readonly agentDisplayName?: string;
  /** `persona.name` when set: with `agentDisplayName`, the memory layer's `selfNames`. */
  readonly personaName?: string;
  readonly composedSystemPrompt: string | undefined;
  readonly state: BuilderRuntimeStateView;
  /** Replayable config for `AgentStarted.config.snapshot`; only the Cortex reporter reads it. */
  readonly runConfig?: RunConfigSnapshotFields;
}

/**
 * Resolve meta-tools, build the cortex reporter layer, call `createRuntime`,
 * resolve `ExecutionEngine`, and conditionally merge the cortex reporter
 * into `runtimeWithCortex`. Returns the bundle expected by the rest of
 * `buildEffect()`.
 *
 * Pure refactor — body is verbatim from the four pre-W25-T10 sub-blocks
 * (lines 2138–2316 + 2346–2361 in the 4,641-LOC builder.ts checkpoint).
 */
export const buildBaseRuntimeAndEngine = (
  deps: BuildBaseRuntimeDeps,
): Effect.Effect<BuildBaseRuntimeResult> => {
  const { agentId, composedSystemPrompt, state } = deps;

  return Effect.gen(function* () {
    // Task-facing defaults only (2026-07-10). Wire measurement: the old
    // default set (brief+find+pulse+recall) consumed 67% of the tool-schema
    // budget on EVERY request while live traces showed zero meta-tool calls —
    // and `find`'s scope:"auto" silently fell back to WEB SEARCH on a run
    // whose caller allowlisted two file tools. Leading harnesses (Claude
    // Agent SDK / Claude Code) expose task tools only; harness state is
    // INJECTED into the prompt, never offered back to the model as callable
    // schemas.
    //
    // - brief/pulse: opt-in. Introspection the harness already knows and can
    //   inject; asking the model to fetch it costs schema tokens every turn.
    // - find: on ONLY when documents are configured — then it is their
    //   retrieval surface. Otherwise opt-in, which also removes the silent
    //   web-egress default. (Post-build `agent.ingest()` users enable via
    //   .withMetaTools({ find: true }).)
    // - recall: stays. Load-bearing — tool-result preview+ref projections
    //   instruct "use recall(<key>)" for overflow data.
    // Explicit .withMetaTools(config|false) still overrides everything.
    const effectiveMetaTools:
      | import("../../types.js").MetaToolsConfig
      | false
      | undefined =
      state._metaTools !== undefined
        ? state._metaTools // explicit config or false
        : state._enableTools
        ? {
            brief: false,
            find: state._documents.length > 0,
            pulse: false,
            recall: true,
            // todo (P6a) stays opt-in until it passes the cross-tier lift gate
            // (default-on requires ablation per project rule — see
            // wiki/Research/Harness-Reports/2026-07-07-capability-gap-synthesis.md).
            // Resolves to off here (no brief/pulse) — see harnessSkillInjectable.
            harnessSkill: true,
          }
        : undefined; // no tools enabled — no meta-tools either

    // Resolve meta-tools configuration before building the runtime
    let kernelMetaTools: KernelMetaToolsConfig | undefined;
    if (effectiveMetaTools) {
      const mt = effectiveMetaTools;

      // Determine model tier for harness skill selection
      const tier: "frontier" | "local" =
        state._provider === "ollama" || state._provider === "litellm"
          ? "local"
          : "frontier";

      // Resolve harness content (filesystem or inline string)
      let harnessContent: string | undefined;
      // Honest default: the kernel injects the skill text only when brief or
      // pulse is on, so resolve it to off when neither is (no write-only field).
      if (harnessSkillInjectable(mt)) {
        const { resolveHarnessSkill } = yield* Effect.promise(
          () => import("../../harness-resolver.js"),
        );
        // The skill text is GENERATED from the enabled set so the prompt can
        // never teach a tool the model cannot call (harness-resolver.ts).
        const resolved = yield* Effect.promise(() =>
          resolveHarnessSkill(mt.harnessSkill ?? true, tier, {
            brief: mt.brief === true,
            find: mt.find === true,
            pulse: mt.pulse === true,
            recall: mt.recall === true,
            todo: mt.todo === true,
          }),
        );
        if (resolved) harnessContent = resolved;
      }

      kernelMetaTools = {
        brief: mt.brief,
        find: mt.find,
        pulse: mt.pulse,
        recall: mt.recall,
        recallConfig: mt.recallConfig,
        findConfig: mt.findConfig,
        // Pick only what the kernel's pulse reads; useLLMRecommendation has no kernel counterpart.
        pulseConfig: mt.pulseConfig
          ? {
              includeBehavior: mt.pulseConfig.includeBehavior,
              includeControllerDecisions: mt.pulseConfig.includeControllerDecisions,
            }
          : undefined,
        relate: mt.relate,
        todo: mt.todo,
        checkpoint: mt.checkpoint,
        staticBriefInfo: {
          indexedDocuments: [],
          availableSkills: [],
          memoryBootstrap: {
            semanticLines: 0,
            episodicEntries: 0,
          },
        },
        harnessContent,
        // Agentic-UI (Task 11): thread .withUserInteraction() into the kernel so
        // think.ts offers request_user_input and act.ts intercepts it.
        userInteraction: state._userInteraction !== false,
      };
    }

    // Agentic-UI (Task 11): .withUserInteraction() must reach the kernel even when
    // the other meta-tools are disabled (e.g. no .withTools()). Ensure a minimal
    // metaTools payload carries the flag so the act gate can intercept the pause.
    if (state._userInteraction !== false && !kernelMetaTools) {
      kernelMetaTools = { userInteraction: true };
    }

    // Widening boundary: `_extraLayers` is `Layer.Layer<never, unknown, unknown>`
    // on the public builder seam (builder.ts `withLayers()`) — `never` is the
    // maximally-permissive success-channel type given `Layer`'s `in ROut`
    // (contravariant) variance, deliberately chosen over `any`/`unknown` so
    // the public signature still requires a real `Layer`. `RuntimeOptions
    // .extraLayers` (runtime-types.ts) is `Layer.Layer<any, any, any>` —
    // pre-existing debt in `createRuntime`'s own option surface, out of scope
    // here — and TypeScript's variance-annotated generic comparison does not
    // let `any` silently absorb a `never` ROut at that position, so one
    // explicit widening is required to bridge the two. This is the ONE place
    // that widening happens for `_extraLayers`.
    const composedExtraLayers = state._extraLayers as
      | Layer.Layer<any, any, any>
      | undefined;
    const llmOverrideLayer = state._llmOverrideLayer;
    /** Merged after `ExecutionEngine` is resolved so init does not run under transient `provide` scope (see CortexReporterLive). */
    let cortexReporterLayer: Layer.Layer<unknown> | null = null;
    if (state._cortexUrl !== null) {
      const { RuntimeCortexReporterLive } = yield* Effect.promise(
        () => import("../../cortex-reporter.js"),
      );
      cortexReporterLayer = RuntimeCortexReporterLive(
        state._cortexUrl,
        deps.runConfig ? { agentId, fields: deps.runConfig } : undefined,
      ) as Layer.Layer<unknown>;
    }

    // Compile harness registrations into a HarnessPipeline when `.withHarness()` was called.
    const harnessPipeline: HarnessPipeline | undefined =
      state._harnessRegistrations.length > 0
        ? (() => {
            const reg = new RegistrationHarness();
            for (const fn of state._harnessRegistrations) fn(reg);
            return new HarnessPipeline(reg._collected);
          })()
        : undefined;

    const baseRuntime = createRuntime({
      agentId,
      // `.withName()` labels the run (`AgentStarted.agentDisplayName`); the id
      // is `<name>-<epoch>` unless `.withAgentId()` pinned it.
      ...(deps.agentDisplayName !== undefined ? { agentDisplayName: deps.agentDisplayName } : {}),
      ...(deps.personaName !== undefined ? { personaName: deps.personaName } : {}),
      provider: state._provider,
      providerConfig: state._providerConfig,
      model: state._model,
      receiptSigningKey: state._receiptSigningKey,
      thinking: state._thinking,
      thinkingOptions: state._thinkingOptions,
      temperature: state._temperature,
      maxTokens: state._maxTokens,
      numCtx: state._numCtx,
      ollamaTimeoutMs: state._ollamaTimeoutMs,
      memoryTier: state._memoryTier,
      maxIterations: state._maxIterations,
      enableGuardrails: state._enableGuardrails,
      enableVerification: state._enableVerification,
      verificationOnReject: state._verificationOptions?.onReject,
      enableCostTracking: state._enableCostTracking,
      enableAudit: state._enableAudit,
      enableReasoning: state._enableReasoning,
      enableTools: state._enableTools,
      enableObservability: state._enableObservability,
      observabilityOptions: state._enableObservability ? state._observabilityOptions : undefined,
      enablePrompts: state._enablePrompts,
      enableKillSwitch: state._enableKillSwitch,
      enableBehavioralContracts: state._enableBehavioralContracts,
      behavioralContract: state._behavioralContract,
      toolPolicy:
        state._policy?.egress !== undefined
          ? { ...state._policy.tools, egress: state._policy.egress }
          : state._policy?.tools,
      enableSelfImprovement: state._enableSelfImprovement,
      testScenario: state._testScenario,
      extraLayers: composedExtraLayers,
      // No cast needed: `_llmOverrideLayer` is typed `Layer.Layer<LLMService>`
      // on the public builder seam (builder.ts `withReplayLLM`), matching
      // `RuntimeOptions.llmOverrideLayer` exactly.
      llmOverrideLayer,
      systemPrompt: composedSystemPrompt,
      environmentContext: state._environmentContext,
      mcpServers:
        state._mcpServers.length > 0 ? state._mcpServers : undefined,
      reasoningOptions: state._reasoningOptions,
      enableGateway: !!state._gatewayOptions,
      gatewayOptions: state._gatewayOptions,
      contextProfile: state._contextProfile,
      resultCompression: state._resultCompression,
      telemetryConfig: state._telemetryConfig,
      // W0.5 result→trace linkage: the SAME resolved tracing dir that
      // composeTracingLayer hands TraceRecorderServiceLive (builder.ts
      // `tracingConfig: self._tracingConfig`) rides into the engine config so
      // the finalize seam can derive `<traceDir>/<runId>.jsonl` honestly.
      // null (tracing disabled) => metadata carries no tracePath.
      traceDir: state._tracingConfig === null ? null : state._tracingConfig.dir,
      // When memory is enabled without an explicit dbPath (v0.12: memory is
      // off in a bare builder, so this means the user opted in via
      // `.withMemory()` / `.withLearning()` / a HarnessProfile without
      // passing `{ dbPath }`) resolve a stable
      // user-scope db path (`~/.reactive-agents/memory/<agentId>/memory.db`).
      // Explicit `.withMemory({ dbPath: ... })` consumers keep their
      // configured path; explicit-disable paths bypass this entirely.
      //
      // Test environment isolation: when `_provider === "test"` OR
      // `NODE_ENV === "test"` (bun:test sets the latter automatically)
      // auto-resolve to SQLite's `:memory:` in-process db instead of the
      // OS-scope path. Catches both the TestLLMServiceLayer convention
      // AND builder-contracts tests that use `.withProvider("anthropic")`
      // for shape-only validation without real LLM calls. Avoids
      // accumulating `~/.reactive-agents/memory/<agentId>/memory.db` files on
      // dev machines + CI runners; tests still exercise the full memory
      // stack but discard state on process exit.
      memoryOptions:
        state._enableMemory &&
        (!state._memoryOptions || !state._memoryOptions.dbPath)
          ? {
              ...(state._memoryOptions ?? {}),
              dbPath:
                state._provider === "test" ||
                process.env.NODE_ENV === "test"
                  ? ":memory:"
                  : defaultUserMemoryPath(agentId),
            }
          : state._memoryOptions,
      guardrailsOptions: state._guardrailsOptions,
      verificationOptions: state._verificationOptions,
      enableJudgment: state._enableJudgment,
      judgmentOptions: state._judgmentOptions,
      ...(state._judgmentShadowDbPath !== undefined
        ? { judgmentShadowDbPath: state._judgmentShadowDbPath }
        : {}),
      costTrackingOptions: state._costTrackingOptions,
      circuitBreakerConfig: state._circuitBreakerConfig,
      rateLimiterConfig: state._rateLimiterConfig,
      // The user's own `.withRequiredTools()` config, unmodified unless a
      // `.withContract()` declares `kind: "required"` tools, which are unioned
      // in (P2b execute-time enforcement) so they reach KernelInput.requiredTools
      // via classifier.ts:73-74 → pre-loop-dispatch.ts:149. Does NOT auto-enable
      // adaptive classification for reasoning+tools callers — that default was
      // removed 2026-07-29: it silently defeated classifier.ts:82-116's opt-in
      // fix (0pp accuracy lift at +25%..+167% token cost, cross-tier ablation).
      // Both name lists resolve aliases and removed CLI names here, once, so
      // every reader (schema filter, kernel gate, verifier) sees concrete
      // tool names: `requiredTools: ["git-cli"]` is met by a shell-execute call.
      // The agent's own tool names stay literal (a custom tool named `web`).
      requiredTools: resolveRequiredToolNames(
        mergeContractRequiredTools(state._requiredToolsConfig, state._taskContract),
        ownToolNames(state._toolsOptions, (state._agentTools ?? []).map((t) => t.name)),
      ),
      allowedTools: resolveToolNameList(
        state._toolsOptions?.allowedTools,
        ownToolNames(state._toolsOptions, (state._agentTools ?? []).map((t) => t.name)),
      ),
      focusedTools: state._toolsOptions?.focusedTools,
      availableLazyServers: state._toolsOptions?.availableLazyServers,
      riskLevels: state._toolsOptions?.riskLevels,
      maxCallsPerTool: state._toolsOptions?.maxCallsPerTool,
      // A `.withContract()` declaring `kind: "forbidden"` tools excludes those
      // names from the execute-time exposed schema (P2b forbidden-half). Per
      // task-contract.ts:33-34 forbidden = "MUST NOT be visible to the LLM";
      // tool-schemas.ts reads this and drops the names AFTER MCP discovery.
      forbiddenTools: contractForbiddenTools(state._taskContract),
      // C2: the FULL declared TaskContract → reasoning-think → reasoning-service
      // → strategy → KernelInput.taskContract → compileRunContract. Required/
      // forbidden tools are also flattened above (requiredTools/forbiddenTools)
      // for the execute-time gate; this carries the whole contract (incl.
      // outputShape.mustInclude) so the RunContract compiles declared output
      // sections as deterministic requirements.
      taskContract: state._taskContract,
      adaptiveToolFiltering: state._toolsOptions?.adaptive,
      builtins: builtinsAsList(state._toolsOptions?.builtins),
      toolDisclosure: state._toolsOptions?.disclosure,
      toolSchemaBudget: state._toolsOptions?.schemaBudget,
      enableMemory: state._enableMemory,
      enableExperienceLearning: state._enableExperienceLearning,
      enableMemoryConsolidation: state._enableMemoryConsolidation,
      consolidationConfig: state._consolidationConfig,
      executionTimeoutMs: state._executionTimeoutMs,
      retryPolicy: state._retryPolicy,
      sessionPersist: state._sessionPersist,
      sessionMaxAgeDays: state._sessionMaxAgeDays,
      skillPersistence: state._skillPersistence,
      debrief: state._debrief,
      loggingConfig: state._loggingConfig as
        | import("@reactive-agents/observability").LoggingConfig
        | undefined,
      enableHealthCheck: state._enableHealthCheck,
      minIterations: state._minIterations,
      taskContext: state._taskContext,
      verificationStep: state._verificationStep,
      outputValidator: state._outputValidator,
      outputValidatorOptions: state._outputValidatorOptions,
      customTermination: state._customTermination,
      enableReactiveIntelligence: state._enableReactiveIntelligence,
      // The opt-in calibration tiers ride this channel to the engine's
      // calibration setup; unchanged when `.withCalibration` set none.
      reactiveIntelligenceOptions: withCalibrationTiers(
        resolveReactiveIntelligenceOptions(
          state._reactiveIntelligenceOptions,
          state._enableReactiveIntelligence,
          state._provider,
          process.env.NODE_ENV,
        ),
        state._calibrationOptions,
      ),
      // Presence of the config IS the gate: `.withSkills()` with no args means
      // workspace discovery (skills spec step 2).
      ...(state._skillsConfig
        ? {
            skills: {
              ...(state._skillsConfig.paths?.length ? { paths: [...state._skillsConfig.paths] } : {}),
              ...(state._skillsConfig.activate?.length
                ? { activate: [...state._skillsConfig.activate] }
                : {}),
              ...(state._skillsConfig.global === true ? { global: true } : {}),
              ...(state._skillsConfig.workspace === false ? { workspace: false } : {}),
            },
          }
        : {}),
      fallbackConfig: state._fallbackConfig,
      providerExplicit: state._providerExplicit,
      pricingRegistry:
        Object.keys(state._pricingRegistry).length > 0
          ? state._pricingRegistry
          : undefined,
      metaTools: kernelMetaTools,
      // Auto-enable calibration when reasoning is active and the user hasn't
      // touched `.withCalibration()`. An explicit `.withCalibration("skip")` is
      // honored as a real opt-out (P0-9) — see resolveCalibrationSetting.
      calibration: resolveCalibrationSetting(
        state._calibration,
        state._enableReasoning,
      ),
      leanHarness: state._leanHarness || undefined,
      budgetLimits: state._budgetLimits,
      grounding: state._groundingConfig,
      fabricationGuard: state._fabricationGuard,
      stallPolicy: state._stallPolicy,
      horizonProfile: state._longHorizon ? "long" : undefined,
      // Opt-in todo guidance (default off): only when todo is on AND an option is set.
      checklistGuidance:
        effectiveMetaTools && effectiveMetaTools.todo === true
          ? effectiveMetaTools.todoGuidance
          : undefined,
      adaptiveHarness: state._adaptiveHarness || undefined,
      modelRouting: state._modelRouting,
      durableRuns: state._durableRuns,
      // F2: auto-feed per-tool requiresApproval flags into the policy so
      // shell-execute / code-execute / file-write (and any custom tool that
      // declares the flag) are gated without the integrator re-listing each
      // name. Only the actually-registered tools are considered (built-ins
      // always; the terminal/shell tool only when enabled; custom tools as
      // provided). `commands` rides along: the same list reaches every shell
      // via `approvalCommandsOf` (tool-mcp-registrations).
      approvalPolicy: (() => {
        const posture = state._policy?.tools?.posture;
        const postureIsAnswerForMe = posture === "answer-for-me";
        const postureIsAuto = posture === "auto";
        const autoAnswerForMeConfigured =
          postureIsAuto &&
          (state._approvalPolicy?.answerForMe !== undefined ||
            state._policy?.tools?.answerForMe !== undefined);
        if (!state._approvalPolicy && !postureIsAnswerForMe && !autoAnswerForMeConfigured) {
          return undefined;
        }
        const model =
          state._approvalPolicy?.answerForMe?.model ??
          state._policy?.tools?.answerForMe?.model ??
          state._judgmentOptions?.model;
        // Unset everywhere: the judge uses its backend's default (`defaultAnswerTimeoutMs`).
        const timeoutMs = [
          state._approvalPolicy?.answerForMe?.timeoutMs,
          state._policy?.tools?.answerForMe?.timeoutMs,
          state._judgmentOptions?.timeoutMs,
        ].find((ms) => ms !== undefined && Number.isFinite(ms) && ms > 0);
        const mergedAnswerForMe =
          postureIsAnswerForMe ||
          state._approvalPolicy?.answerForMe !== undefined ||
          autoAnswerForMeConfigured
            ? {
                ...(state._policy?.tools?.answerForMe ?? {}),
                ...(state._approvalPolicy?.answerForMe ?? {}),
                ...(model !== undefined ? { model } : {}),
                ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                // Auto Stage-2: restrict judging to unknown-effect calls on System-1 backends only;
                // destructive calls and non-System-1/session-LLM fallbacks always pause for a person.
                ...(postureIsAuto
                  ? { allowedEffects: ["unknown" as const], system1Only: true }
                  : {}),
              }
            : undefined;
        const authored = {
          ...(state._approvalPolicy ?? {}),
          ...(mergedAnswerForMe !== undefined ? { answerForMe: mergedAnswerForMe } : {}),
        };
        const mode = state._approvalPolicy?.mode ?? (state._durableRuns ? "detach" : "block");
        return configureApprovalPolicy(authored, mode, [
          ...builtinTools.map((t) => t.definition),
          ...(state._toolsOptions?.terminal ? [shellExecuteTool] : []),
          ...(state._toolsOptions?.tools ?? []).map((t) => t.definition),
        ]);
      })(),
      harnessPipeline,
    });

    const engine = yield* (ExecutionEngine.pipe(
      Effect.provide(baseRuntime),
    ) as Effect.Effect<Context.Tag.Service<typeof ExecutionEngine>, never>);

    // `createRuntime` returns an inferred Layer whose R/E channels leak `any`
    // due to internal `as any` casts in runtime.ts; widen to a local
    // `Layer.Layer<unknown, unknown, unknown>` view at this boundary so the
    // rest of buildEffect (and {@link BuildBaseRuntimeResult}) can consume it
    // without `any`.
    const baseRuntimeView = baseRuntime as unknown as Layer.Layer<
      unknown,
      unknown,
      unknown
    >;

    const runtimeWithCortex: Layer.Layer<unknown, unknown, unknown> =
      cortexReporterLayer
        ? Layer.merge(
            baseRuntimeView,
            cortexReporterLayer.pipe(
              // Layer.merge does not auto-feed sibling outputs into sibling requirements.
              // Explicitly provide baseRuntime so reporter can resolve EventBus.
              Layer.provide(baseRuntimeView),
            ),
          )
        : baseRuntimeView;

    // Unconditional (unlike the opt-in cortex reporter above): prints the
    // ACTUAL per-iteration visible tool surface, self-gated on obs/verbosity
    // exactly like every other console line — see tool-surface-reporter.ts.
    const { RuntimeToolSurfaceReporterLive } = yield* Effect.promise(
      () => import("../../tool-surface-reporter.js"),
    );
    // Same unconditional/self-gated contract: surfaces tool-result compression
    // (raw→shown, budget, window) so an overflowing result the model can't see
    // in full is visible on sight rather than via RA_PROMPT_DUMP archaeology.
    const { RuntimeContextCompressionReporterLive } = yield* Effect.promise(
      () => import("../../context-compression-reporter.js"),
    );
    const runtimeWithReporters: Layer.Layer<unknown, unknown, unknown> = Layer.merge(
      Layer.merge(
        runtimeWithCortex,
        (RuntimeToolSurfaceReporterLive as Layer.Layer<unknown>).pipe(
          Layer.provide(baseRuntimeView),
        ),
      ),
      (RuntimeContextCompressionReporterLive as Layer.Layer<unknown>).pipe(
        Layer.provide(baseRuntimeView),
      ),
    );

    return {
      baseRuntime: baseRuntimeView,
      runtimeWithCortex: runtimeWithReporters,
      engine,
      kernelMetaTools,
    };
  });
};
