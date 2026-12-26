/**
 * `buildEffect()` body — `ReactiveAgentBuilder.buildEffect()` (and the
 * private `warnIfImplicitTestProvider()` helper it calls) moved out of
 * `builder.ts` (2026-10-20 builder decomp, GH #218 / HS-248).
 *
 * The class method is a thin delegate that forwards the live mutable builder
 * state (the `asBuilderState` view from `builder/withers/_state.ts`) and
 * returns this module's Effect. No logic changed — the generator body was
 * moved verbatim with the local `const self = this` replaced by the `state`
 * parameter.
 */

import { Effect, Layer } from 'effect'
import { defaultDurableRunsDir, durableConfigHash } from '../../services/run-store.js'
import { makeActiveRuns } from '../../engine/active-runs.js'
import { DEFAULT_MAX_ITERATIONS } from '../../run-defaults.js'
import { buildSubAgentSystemPrompt } from '../helpers.js'
import {
    buildBaseRuntimeAndEngine,
    type BuilderRuntimeStateView,
} from '../build-effect/runtime-construction.js'
import { resolveApprovalPolicy } from '../build-effect/approval-autofeed.js'
import { buildRunConfigSnapshot } from '../build-effect/run-config-snapshot.js'
import { fetchAndMergePricing } from '../build-effect/pricing-fetch.js'
import { setupParentContext } from '../build-effect/parent-context.js'
import { buildToolMcpRegistrations } from '../build-effect/tool-mcp-registrations.js'
import { hasCapabilityTools, mergeContractRequiredTools } from '../contract-tool-set.js'
import { documentStoreLayer, ingestRagDocuments } from '../build-effect/rag-ingestion.js'
import { agentWorkspaceLayer } from '../../engine/start-run.js'
import { providerKeyCheckFor, providerKeyCheckLayer } from '../../engine/provider-key-preflight.js'
import { agentAdditionalRootsLayer } from '../withers/additional-roots.js'
import { normalizeRoots } from '@reactive-agents/tools'
import { agentWorkspaceContextLayer } from '../../engine/workspace-context.js'
import { HumanGateLive, humanGateLayer } from '../../engine/human-gate.js'
import { ensureTrustGrantStoreLayer } from '../../runtime-policy-layer.js'
import { shouldAutoEnableDynamicSubAgents } from '../build-effect/sub-agent-trust-narrowing.js'
import { composeHealthLayer } from '../build-effect/health-layer.js'
import { composeTracingLayer } from '../build-effect/tracing-layer.js'
import { instantiateAgent } from '../build-effect/agent-instantiation.js'
import { connectMcpAtBuild } from '../build-effect/mcp-connect-at-build.js'
import type { ReactiveAgent } from '../../reactive-agent.js'
import type { MCPServerConfig } from '../../runtime.js'
import type { BuilderState } from '../withers/_state.js'

/**
 * Warn when the provider silently resolves to `"test"` without expressed
 * user intent (W0.3, Local-Tier Reliability program). The builder's
 * `_provider` default is `"test"`, so a user who never chooses a provider
 * gets canned output that reports success with no model ever called (the
 * program's named "fake green" trap at the framework's front door). Signal
 * only: no throw, no default flip.
 *
 * Explicit arms stay silent: `.withProvider(...)` (also used by `quick()`
 * and `fromConfig()`), `.withTestScenario(...)`, and `.withReplayLLM(...)`:
 * with a replay LLM override the `_provider` field is irrelevant, so
 * warning about canned test output would be a false positive.
 *
 * Called from {@link runBuilderBuildEffect}'s Effect.gen, which `build()`
 * runs at `Effect.runPromise(deps.buildEffect())`: one call site covers both
 * public terminals with exactly one warning per build. Not per run():
 * emitting here (build time) keeps the cost at one line per agent
 * construction.
 */
const warnIfImplicitTestProvider = (state: BuilderState): void => {
    if (
        state._provider === 'test' &&
        !state._providerExplicit &&
        state._llmOverrideLayer === undefined &&
        (state._fallbackConfig?.chain?.length ?? 0) === 0
    ) {
        console.warn(
            "[reactive-agents] ⚠ No provider was chosen: this agent silently defaults to the \"test\" provider, " +
            "which returns canned output and reports success without ever calling a model. " +
            "Choose one explicitly with .withProvider(\"anthropic\"|\"openai\"|\"ollama\"|...), " +
            "or make the test provider intentional with .withProvider(\"test\") / .withTestScenario(...).",
        )
    }
}

/**
 * Build the agent as an Effect (advanced async version).
 *
 * Returns an Effect that, when run, instantiates the agent.
 * Useful for composing agent creation into larger Effect workflows.
 *
 * @returns Effect that produces a ReactiveAgent
 */
export const runBuilderBuildEffect = <TOut>(
    state: BuilderState,
): Effect.Effect<ReactiveAgent<TOut>, Error> => {
    return Effect.gen(function* () {
        // Implicit-test-provider warning (W0.3): runs on BOTH public build
        // terminals. `build()` delegates to this effect, so a single call
        // site here satisfies the file's own duplication convention
        // ("buildEffect() is also a public entry point", see the strict-
        // validation block below) without double-warning on the Promise
        // path.
        warnIfImplicitTestProvider(state)

        // Under strict validation, fail fast on a missing API key. `build()`
        // already ran the full validateBuild gate before reaching here, but
        // buildEffect() is also a public entry point, so it independently
        // refuses to construct a provider layer that cannot run. Routed
        // through the single build-time read path so the check can never
        // disagree with what the provider actually sees. Default (non-strict)
        // is warn-then-succeed — the run() boundary surfaces a clean typed
        // failure if the agent is actually invoked without a key.
        if (state._strictValidation && !state._lazyValidation) {
            const { providerRequiresApiKey, readProviderApiKey, providerApiKeyName } =
                yield* Effect.promise(() => import('../../build-validation.js'))
            if (
                providerRequiresApiKey(state._provider) &&
                !readProviderApiKey(state._provider) &&
                !state._providerConfig?.apiKey
            ) {
                const keyName = providerApiKeyName(state._provider)
                return yield* Effect.fail(
                    new Error(
                        `Missing ${keyName} for provider "${state._provider}" — the agent cannot run without it. ` +
                            `Set ${keyName}, switch providers, or call .withLazyValidation() to defer this check.`
                    )
                )
            }
        }

        // Automatically fetch remote pricing if a provider was configured.
        // Extracted to ./builder/build-effect/pricing-fetch.ts (W26-B step 1).
        {
            const { registry } = yield* fetchAndMergePricing({
                pricingProvider: state._pricingProvider,
                pricingRegistry: state._pricingRegistry,
                strict: state._strictValidation,
            })
            state._pricingRegistry = registry
        }

        const agentId = state._stableAgentId ?? `${state._name}-${Date.now()}`

        // Compose persona into system prompt if provided
        const composedSystemPrompt = buildSubAgentSystemPrompt(
            state._persona,
            state._systemPrompt,
            state._name
        )

        // Base runtime + cortex + meta-tools + engine resolution — extracted to
        // ./builder/build-effect/runtime-construction.ts (W25-B step 7).
        const { baseRuntime, runtimeWithCortex, engine, kernelMetaTools } =
            yield* buildBaseRuntimeAndEngine({
                agentId,
                // The builder's default name ('agent') is no label; the id stays the fallback.
                ...(state._name !== 'agent' ? { agentDisplayName: state._name } : {}),
                // persona.name is the agent's other self-name for memory (MemoryConfig.selfNames).
                ...(state._persona?.name ? { personaName: state._persona.name } : {}),
                composedSystemPrompt,
                state: state as unknown as BuilderRuntimeStateView,
                // Cortex only: the replayable config for `AgentStarted.config.snapshot`.
                ...(state._cortexUrl !== null
                    ? { runConfig: buildRunConfigSnapshot(state) }
                    : {}),
            })

        const hooks = [...state._hooks]
        const mcpServers = [...state._mcpServers]
        const toolsOptions = state._toolsOptions
        const promptsOptions = state._promptsOptions
        const gatewayOptions = state._gatewayOptions
        const agentTools = state._agentTools
        const allowDynamicSubAgents =
            state._allowDynamicSubAgents ||
            shouldAutoEnableDynamicSubAgents({
                enableTools: state._enableTools,
                policy: state._policy,
                allowedTools: toolsOptions?.allowedTools,
            })
        const dynamicSubAgentOptions = state._dynamicSubAgentOptions
        const parentProvider = state._provider
        const parentModel = state._model
        const streamDensity = state._streamDensity
        const errorHandler = state._errorHandler
        const enableHealthCheck = state._enableHealthCheck
        const sessionPersist = state._sessionPersist
        const sessionMaxAgeDays = state._sessionMaxAgeDays
        const documents = [...state._documents]
        const agentIdCapture = agentId

        // Capture parent config for sub-agent inheritance — sub-agents get
        // the same infrastructure as the parent without explicit configuration.
        const parentReasoningOptions = state._reasoningOptions
        const parentEnableGuardrails = state._enableGuardrails
        const parentEnableObservability = state._enableObservability
        const parentObservabilityOptions = state._observabilityOptions
        const parentContextProfile = state._contextProfile
        const parentEnableCostTracking = state._enableCostTracking
        // Cross-cutting inheritance (2026-07-23) — a sub-agent operates under
        // the parent's judgment + safety constraints, not rubber-stamped.
        const parentTaskContract = state._taskContract
        const parentFabricationGuard = state._fabricationGuard
        const parentGrounding = state._groundingConfig
        const parentApprovalPolicy = resolveApprovalPolicy(state)
        const parentToolPolicy =
            state._policy?.egress !== undefined
                ? { ...state._policy.tools, egress: state._policy.egress }
                : state._policy?.tools

        for (const hook of hooks) {
            yield* engine.registerHook(hook)
        }

        // Parent-context wiring for sub-agent registrations.
        // Extracted to ./builder/build-effect/parent-context.ts (W26-B step 2).
        const parentCtx = setupParentContext()
        const getParentContext = parentCtx.getParentContext

        if (agentTools.length > 0 || allowDynamicSubAgents) {
            yield* parentCtx.registerCaptureHook(engine)
        }

        // Register custom prompt templates if configured
        if (
            promptsOptions?.templates &&
            promptsOptions.templates.length > 0
        ) {
            const { PromptService } = yield* Effect.promise(
                () => import('@reactive-agents/prompts')
            )
            // `as any` justified: resolving a dynamically-imported service Tag
            // against `baseRuntime`, whose R/E/ROut channels are intentionally
            // erased to `unknown` at the build seam (see BuildBaseRuntimeResult
            // in runtime-construction.ts — tightening them is a separate refactor).
            const promptService = yield* (PromptService as any).pipe(
                Effect.provide(baseRuntime)
            )
            for (const template of promptsOptions.templates) {
                yield* (promptService as { register: (t: unknown) => Effect.Effect<unknown> }).register(template)
            }
        }

        // ── MCP servers, custom tools, agent tools: bake into the runtime layer ────
        // Extracted to ./builder/build-effect/tool-mcp-registrations.ts (W26-B step 3).
        const { fullRuntime: fullRuntimeAfterTools } =
            yield* buildToolMcpRegistrations({
                runtimeWithCortex,
                mcpServers,
                toolsOptions,
                // Same list the run config carries, so a removed CLI name
                // there (`git-cli`) registers the scoped shell it resolves to.
                requiredTools: mergeContractRequiredTools(
                    state._requiredToolsConfig,
                    state._taskContract,
                )?.tools,
                agentTools,
                allowDynamicSubAgents,
                dynamicSubAgentOptions,
                agentId,
                parentName: state._name,
                getParentContext,
                parentScratchpadWriter: (key: string, value: string) => {
                  state._scratchpad.set(key, value);
                },
                parentProvider,
                parentModel,
                parentReasoningOptions,
                parentEnableGuardrails,
                parentEnableObservability,
                parentObservabilityOptions,
                parentContextProfile,
                parentEnableCostTracking,
                parentTestScenario: state._testScenario,
                // Cross-cutting inheritance (2026-07-23) — judgment + safety
                // to the child. Undefined-spread so an unset field is absent,
                // not a written `undefined` (keeps createLightRuntime's
                // presence checks honest).
                ...(parentTaskContract !== undefined ? { parentTaskContract } : {}),
                ...(parentFabricationGuard !== undefined ? { parentFabricationGuard } : {}),
                ...(parentGrounding !== undefined ? { parentGrounding } : {}),
                ...(parentApprovalPolicy !== undefined ? { parentApprovalPolicy } : {}),
                ...(parentToolPolicy !== undefined ? { parentToolPolicy } : {}),
                ...(state._budgetLimits !== undefined ? { parentBudgetLimits: state._budgetLimits } : {}),
                ...(Object.keys(state._pricingRegistry).length > 0 ? { parentPricingRegistry: state._pricingRegistry } : {}),
            })
        let fullRuntime: Layer.Layer<unknown, unknown, unknown> = fullRuntimeAfterTools

        // Per-agent document store + ingestion + meta-tool back-fill — ./builder/build-effect/rag-ingestion.ts
        const ragStore = yield* ingestRagDocuments({
            documents,
            store: state._documentStore,
            enableTools: state._enableTools,
            toolsOptions,
            agentTools,
            allowDynamicSubAgents,
            mcpServers,
            kernelMetaTools,
        })

        // Wire health layer when enabled — extracted to ./builder/build-effect/health-layer.ts (W25-B step 5)
        fullRuntime = composeHealthLayer(fullRuntime, {
            enableHealthCheck,
            agentName: agentIdCapture,
        })

        // Wire tracing layers when .withTracing() was called — extracted to ./builder/build-effect/tracing-layer.ts (W25-B step 6)
        fullRuntime = yield* composeTracingLayer(fullRuntime, {
            tracingConfig: state._tracingConfig,
        })

        // Every fiber the agent runtime starts searches this agent's store.
        if (ragStore) fullRuntime = Layer.merge(fullRuntime, documentStoreLayer(ragStore))
        // The agent's working directory (`.withTools({ workspace })`), bound as each run's file root.
        const workspace = state._toolsOptions?.workspace
        if (workspace !== undefined) fullRuntime = Layer.merge(fullRuntime, agentWorkspaceLayer(workspace))
        // A hosted provider with no key in its config: the bootstrap phase checks the environment at run start (engine/provider-key-preflight.ts).
        const keyCheck = providerKeyCheckFor(state)
        if (keyCheck !== undefined) fullRuntime = Layer.merge(fullRuntime, providerKeyCheckLayer(keyCheck))
        // `.withTools({ additionalRoots })` (resolved by the wither), bound into the tools path policy per run.
        const additionalRoots = state._toolsOptions?.additionalRoots
        if (additionalRoots !== undefined) {
            const roots = normalizeRoots(additionalRoots.map((r) => ({ path: r.path, access: r.access ?? 'read' })))
            fullRuntime = Layer.merge(fullRuntime, agentAdditionalRootsLayer(roots))
        }
        // `.withTools({ workspaceContext: true })`: render the run's workspace into the Environment block (engine/workspace-context.ts).
        if (state._toolsOptions?.workspaceContext === true) fullRuntime = Layer.merge(fullRuntime, agentWorkspaceContextLayer)
        // The agent's live human gate: a `detach` approval or a
        // request_user_input question on a non-durable run waits here for
        // approveRun/denyRun/respondToInteraction (engine/human-gate.ts).
        const interactionTimeoutMs = state._userInteraction !== false ? state._userInteraction.timeoutMs : undefined
        fullRuntime = Layer.merge(
            fullRuntime,
            interactionTimeoutMs !== undefined ? humanGateLayer({ interactionTimeoutMs }) : HumanGateLive,
        )
        fullRuntime = ensureTrustGrantStoreLayer(fullRuntime)

        // ManagedRuntime + ReactiveAgent construction extracted to
        // ./builder/build-effect/agent-instantiation.ts (W26-B step 4).
        // With MCP servers, the runtime is built here so a failed connect
        // fails the build (typed MCPConnectionError), not the first run.
        const agent = instantiateAgent({
            engine,
            fullRuntime,
            agentId,
            name: state._name,
            scratchpad: state._scratchpad,
            a2aDefaultPort: state._a2aOptions?.port,
            a2aDefaultBasePath: state._a2aOptions?.basePath,
            judgmentAutoShadow: state._judgmentShadowDbPath !== undefined,
            mcpServerNames: mcpServers.map((s) => s.name),
            gatewayOptions,
            streamDensity,
            hasParentCallbacks: agentTools.length > 0 || allowDynamicSubAgents,
            parentCtxRef: parentCtx.ref,
            errorHandler,
            sessionPersist,
            sessionMaxAgeDays,
            ragStore,
            kernelMetaTools: kernelMetaTools
                ? (kernelMetaTools as {
                      find?: boolean
                      staticBriefInfo?: {
                          indexedDocuments: Array<{ source: string; chunkCount: number; format: string }>
                      }
                  })
                : undefined,
            channelsConfig: state._channelsConfig,
            capabilities: {
                minIterations: state._minIterations,
                taskContext: state._taskContext,
                systemPrompt: composedSystemPrompt,
                verificationStep: state._verificationStep,
                outputValidator: state._outputValidator,
                outputValidatorOptions: state._outputValidatorOptions,
                customTermination: state._customTermination,
                modelRouting: state._modelRouting,
                toolIntentClassifier: state._toolIntentClassifier,
                // chat()'s default routing: an agent with capability tools takes the tool loop.
                hasCapabilityTools:
                    state._enableTools &&
                    hasCapabilityTools({
                        toolsOptions: state._toolsOptions,
                        requiredTools: mergeContractRequiredTools(state._requiredToolsConfig, state._taskContract)?.tools,
                        hasMcpServers: state._mcpServers.length > 0,
                        hasAgentTools: state._agentTools.length > 0 || allowDynamicSubAgents,
                        hasDocuments: state._documents.length > 0,
                    }),
            },
            // Phase C: when durable runs are enabled, resolve the same
            // checkpoint dir + identity configHash execute-stream computes
            // at run start, so agent.resume(runId) can open the store and
            // guard config drift. The default dir comes from the one
            // resolver execute-stream also uses (defaultDurableRunsDir).
            durableResume: state._durableRuns
                ? {
                      dir: state._durableRuns.dir ?? defaultDurableRunsDir(agentId),
                      ...(state._durableRuns.store !== undefined ? { store: state._durableRuns.store } : {}),
                      retention: state._durableRuns.retention,
                      configHash: durableConfigHash({
                          systemPrompt: composedSystemPrompt,
                          provider: state._provider,
                      }),
                      activeRuns: makeActiveRuns(),
                      // Same resolution as the engine config (runtime.ts): one shared default.
                      maxIterations: state._maxIterations ?? DEFAULT_MAX_ITERATIONS,
                  }
                : undefined,
            outputSchemaConfig: state._outputSchemaConfig,
            enableTools: state._enableTools,
            runtimeConfig: {
                thinking: state._thinking,
                thinkingOptions: state._thinkingOptions,
                provider: state._provider,
                model: state._model,
                // Per-agent declared window: read by run-task's capability
                // lookups (never written to the process-wide registry).
                numCtx: state._numCtx,
                // Arc 1 Task 9: threaded through so buildRunTaskEffect can
                // resolve it via resolveReceiptSigningKey (config wins over
                // RA_RECEIPT_KEY env var).
                receiptSigningKey: state._receiptSigningKey,
                // B1 (Move 1 merge, 2026-08-12): whether .withReasoning() was
                // called explicitly. Used only to decide the provider-fault
                // error contract in run() — see reactive-agent.ts's execute().
                enableReasoning: state._enableReasoning,
            },
        })
        return yield* connectMcpAtBuild(agent, mcpServers.length)
    }) as Effect.Effect<ReactiveAgent<TOut>, Error>
}
