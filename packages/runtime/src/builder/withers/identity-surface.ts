/**
 * Identity + external-surface withers for ReactiveAgentBuilder
 * (2026-10-20 builder decomp, GH #218 / HS-248).
 *
 * Class methods on the builder are thin delegates that mutate state via these
 * helpers and return `this` for chaining; public-contract JSDoc moved verbatim.
 */
import type { AgentPersona, AgentToolOptions, A2AOptions, GatewayOptions } from '../types.js'
import type { ProviderName } from '../types.js'
import type { ChannelsConfig } from '../../channels-config.js'
import { ToolsOptionError } from '../../errors.js'
import type { BuilderState } from './_state.js'
import { invalidMaxCallsPerTool } from './tools.js'
import { validatePersona } from '../persona.js'
import { compileSubAgentInputCheck } from '../build-effect/sub-agent-parameters.js'
import type { DynamicSubAgentOptions } from '../build-effect/sub-agent-delegation-policy.js'
import type { JsonSchemaObject } from '../../engine/finalize/json-schema-contract.js'
import { isKeyedProvider, resolveProviderKey, type AiSdkLanguageModel } from '@reactive-agents/llm-provider'
import { emitBuilderNotice } from '../builder-notice.js'

/**
 * Set the agent's name — used for identification and logging.
 *
 * @param name - Display name for the agent
 * @returns `this` for chaining
 */
export const applyWithName = (state: BuilderState, name: string) => {
    state._name = name
}


/**
 * Pin a stable agent identity for this agent.
 *
 * When set, `build()` uses this value as the `agentId` instead of generating
 * a new `${name}-${Date.now()}` ID. All memory and run data keyed on `agentId`
 * will accumulate across multiple builds that share the same ID.
 *
 * @param id - The stable identifier to use (e.g. a UUID or Cortex session ID).
 */
export const applyWithAgentId = (state: BuilderState, id: string) => {
    state._stableAgentId = id
}


/**
 * Set the agent's persona — a structured way to define behavior and characteristics.
 *
 * The persona is composed into the system prompt, providing guidance on role, background,
 * instructions, tone, traits and response style, in that order; absent fields are
 * omitted. When combined with an explicit system prompt, the persona is prepended
 * before the custom prompt. A `traits` value that is not a string array, or a
 * `responseStyle` outside the accepted values, throws `PersonaOptionError`
 * before any state changes.
 *
 * @param persona - AgentPersona with role, background, instructions, tone, traits and/or responseStyle
 * @param persona.name - Display name of the agent (defaults to `.withName()` value). Default: undefined
 * @param persona.role - What this agent does — injected as the "Role:" section of the system prompt. Default: undefined
 * @param persona.background - Background context or expertise — injected as the "Background:" section. Default: undefined
 * @param persona.instructions - Explicit behavioral instructions — injected as the "Instructions:" section. Default: undefined
 * @param persona.tone - Tone/style guidance (e.g., "professional", "concise", "friendly") — injected as the "Tone:" section. Default: undefined
 * @param persona.traits - Character traits (e.g., `["curious", "direct"]`) — trimmed, empty entries dropped, injected as "Traits: curious, direct". Default: undefined
 * @param persona.responseStyle - Reply format: `"prose"`, `"bullet-points"` or `"structured"` — injected as "Response style:". Default: undefined
 * @returns `this` for chaining
 * @throws PersonaOptionError when `traits` is not a string array or `responseStyle` is not an accepted value
 * @see {@link AgentPersona} — the full named type with the same field docs.
 */
export const applyWithPersona = (state: BuilderState, persona: AgentPersona) => {
    validatePersona(persona, 'withPersona')
    state._persona = persona
}


/**
 * Add custom environment context injected into the system prompt.
 *
 * The framework always injects date, time, timezone, and platform automatically.
 * Use this to add custom context the agent should know without tool calls.
 *
 * Four labels name built-in lines: `Date`, `Time`, `Timezone` and `Platform`
 * (exact, case-sensitive). A field under one of them replaces that built-in
 * line's value in place instead of adding a second line, so
 * `{ Date: "Monday, December 1, 2026" }` lets a replayed or forked run show the
 * recorded date. A `Time` field lists at the end when the time line is off
 * (the default date precision).
 *
 * @param context - Key-value pairs (e.g., `{ "User Location": "San Francisco, CA" }`)
 * @returns `this` for chaining
 * No composable equivalent yet: the `Environment:` block (auto date/time/
 *   timezone/platform + whatever you pass here) is assembled from a
 *   separate `environmentContext` channel (assembly/stages/system-prompt.ts),
 *   not the `input.systemPrompt` that `.compose(h => h.on('prompt.system',
 *   ...))` sees — that hook cannot see or override this block today.
 */
export const applyWithEnvironment = (state: BuilderState, context: Record<string, string>) => {
    state._environmentContext = { ...state._environmentContext, ...context }
}


/**
 * Enable Agent-to-Agent (A2A) protocol server for remote agent invocation.
 *
 * When enabled, the agent exposes a JSON-RPC 2.0 HTTP endpoint at `/.well-known/agent.json`
 * that allows other agents or services to discover and invoke this agent remotely.
 *
 * @param options - A2A configuration
 * @param options.port - HTTP port for the A2A server. Default: 3000
 * @param options.basePath - Base path prefix for all A2A routes. Default: "/"
 * @returns `this` for chaining
 */
export const applyWithA2A = (state: BuilderState, options?: A2AOptions) => {
    state._a2aOptions = options ?? { port: 3000 }
}


/**
 * Enable the persistent gateway for autonomous agent behavior.
 *
 * Configures heartbeats (adaptive by default), cron schedules, webhook endpoints,
 * and a composable policy engine. The gateway is deterministic infrastructure —
 * it only invokes the LLM when intelligence is genuinely needed.
 *
 * @param options - Gateway configuration
 * @param options.timezone - Timezone for cron schedules
 * @param options.heartbeat - { intervalMs?, instruction?, maxConsecutiveSkips? }. `policy` is deprecated and has no effect; set the policy with `policies.heartbeatPolicy`.
 * @param options.crons - Scheduled jobs: { schedule, instruction, agentId?, priority?, timezone?, enabled? }[]
 * @param options.webhooks - Webhook endpoints: { path, adapter, secret? }[] (`events` is deprecated and has no effect)
 * @param options.policies - Policy limits: { dailyTokenBudget?, maxActionsPerHour?, heartbeatPolicy?, mergeWindowMs?, requireApprovalFor? }
 * @param options.persistMemoryAcrossRuns - Share stable agent id across gateway runs for memory continuity
 * @param options.port - Gateway HTTP server port
 * @param options.accessControl - Channel access control: { accessPolicy?, allowedSenders?, blockedSenders?, mode?, sessionTtlDays? }
 * @param options.queue - Inbound event queue: { capacity? (default 100), overflow? ('drop-oldest' default | 'drop-newest') }; events that arrive while the agent is busy wait here instead of being dropped
 * @returns `this` for chaining
 */
export const applyWithGateway = (state: BuilderState, options?: GatewayOptions) => {
    state._gatewayOptions = options ?? {}
}


/**
 * Register the external channel layer (`@reactive-agents/channels`) for webhook/bot ingress.
 *
 * Adapters are started when {@link ReactiveAgent.start} runs (requires `.withGateway()` so the
 * gateway policy engine can evaluate inbound channel `GatewayEvent` values.
 *
 * @param config - Channel configuration
 * @param config.adapters - Message channel adapters (webhooks, bot transports)
 * @param config.triggers - Trigger definitions for channel ingress
 * @param config.defaultAgent - Default agent config for triggered channels
 * @param config.sessions - Session settings: { compactionThreshold?, idleTimeoutMs? }
 * @returns `this` for chaining
 * Use `GatewayOptions.accessControl` for messaging allowlists — separate from this API.
 */
export const applyWithChannels = (state: BuilderState, config: ChannelsConfig) => {
    state._channelsConfig = config
}


/**
 * Set the LLM provider for the agent.
 *
 * The `config` argument (OpenAI-compatible endpoint override) applies to
 * the whole OpenAI-compatible provider family — `"openai"`, `"groq"`,
 * `"xai"`, and `"litellm"` — which all speak the same Chat Completions
 * wire protocol. Use it to point at a LiteLLM proxy, a llama.cpp server's
 * `/v1` API, Deepseek, or any other OpenAI-compatible endpoint at
 * runtime, without predefining `LITELLM_BASE_URL`/`OPENAI_API_KEY`/etc.
 * Silently ignored for `"anthropic"`, `"gemini"`, and `"ollama"` — those
 * speak a different wire protocol. `keepAlive` is the one Ollama-only option.
 * `"ai-sdk"` drives any Vercel AI SDK language model (`config.model`); the model
 * instance carries its own credentials and its id becomes the agent's model.
 *
 * @param provider - One of: `"anthropic"`, `"openai"`, `"ollama"`, `"gemini"`, `"litellm"`, `"groq"`, `"xai"`, `"ai-sdk"`, or `"test"`
 * @param config.model - `"ai-sdk"` only: the AI SDK model, e.g. `bedrock("anthropic.claude-...")`
 * @param config - Optional OpenAI-compatible endpoint override
 * @param config.baseUrl - Base URL for the OpenAI-compatible endpoint (e.g. `"http://localhost:8080/v1"`)
 * @param config.apiKey - API key for the endpoint
 * @param config.headers - Additional HTTP headers to send with requests
 * @param config.useStoredKey - Read the provider's key from the per-user key store (see {@link WithProviderOptions.useStoredKey})
 * @param config.keepAlive - Ollama only: how long the model stays loaded after each call (`"30m"`, seconds, `0`, `-1`); default `"5m"` (see {@link WithProviderOptions.keepAlive})
 * @returns `this` for chaining
 *
 * @example
 * ```typescript
 * import { ReactiveAgents } from "reactive-agents";
 * const agent = await ReactiveAgents.create()
 *   .withProvider("litellm", {
 *     baseUrl: "http://localhost:8080/v1", // llama.cpp server
 *     apiKey: process.env.MY_KEY,
 *     headers: { "X-Custom": "value" },
 *   })
 *   .build();
 * ```
 * @example
 * ```typescript
 * import { ReactiveAgents } from "reactive-agents";
 * // Use the key saved with `rax keys set anthropic` (or in Cortex) when ANTHROPIC_API_KEY is unset.
 * const agent = await ReactiveAgents.create().withProvider("anthropic", { useStoredKey: true }).build();
 * ```
 * @example
 * ```typescript
 * import { ReactiveAgents } from "reactive-agents";
 * // Keep the local model loaded for 30 minutes between calls (Ollama's default is 5).
 * const agent = await ReactiveAgents.create().withProvider("ollama", { keepAlive: "30m" }).build();
 * ```
 */
export const applyWithProvider = (state: BuilderState, provider: ProviderName, config?: WithProviderOptions) => {
    state._provider = provider
    state._providerExplicit = true
    const preservedCacheTtl = state._providerConfig?.anthropicCacheTtl
    // Cache knobs set earlier by `.withModel()` survive a later `.withProvider()`.
    const preservedCacheSystemPrompt = state._providerConfig?.cacheSystemPrompt
    const preserved = {
        ...(preservedCacheTtl !== undefined ? { anthropicCacheTtl: preservedCacheTtl } : {}),
        ...(preservedCacheSystemPrompt !== undefined ? { cacheSystemPrompt: preservedCacheSystemPrompt } : {}),
    }
    const hasPreserved = Object.keys(preserved).length > 0
    if (config === undefined) {
        state._providerConfig = hasPreserved ? preserved : undefined
        return
    }
    const { useStoredKey, ...connection } = config
    // The AI SDK model instance names the model: capability, pricing and telemetry key off its id.
    if (provider === 'ai-sdk' && connection.model !== undefined) state._model = connection.model.modelId
    const resolved =
        useStoredKey === true && connection.apiKey === undefined ? withStoredKey(provider, connection) : connection
    // An explicit `anthropicCacheTtl` on this call wins over the preserved one.
    state._providerConfig = hasPreserved
        ? {
              ...resolved,
              ...preserved,
              ...(resolved.anthropicCacheTtl !== undefined ? { anthropicCacheTtl: resolved.anthropicCacheTtl } : {}),
          }
        : resolved
}

/** The second argument of `.withProvider()`. */
export interface WithProviderOptions {
    /** Base URL for an OpenAI-compatible endpoint (openai, groq, xai, litellm). */
    baseUrl?: string
    /** API key. Set it and the environment and key store are not consulted. */
    apiKey?: string
    /** Additional HTTP headers to send with requests. */
    headers?: Record<string, string>
    /** `"ai-sdk"` only: the Vercel AI SDK language model to drive, e.g. `bedrock("anthropic.claude-...")` (its package carries the credentials). */
    model?: AiSdkLanguageModel
    /**
     * Ollama only: how long the server keeps the model loaded after each call
     * (Ollama's `keep_alive`). A duration string (`"30m"`, `"1h"`), seconds as a
     * number, `0` to unload right after each call, or a negative number to keep
     * it loaded until the server stops. A model unloaded between calls pays its
     * load time again on the next call. Ignored by every other provider.
     * Recorded in the run's `run-started` config as `builder.ollamaKeepAlive`.
     *
     * @default "5m" (the Ollama provider's default)
     */
    keepAlive?: string | number
    /**
     * OpenAI only: sent as `prompt_cache_key` on every request so calls that
     * share a long prefix route to the same prompt cache. Ignored by every
     * other provider.
     *
     * @default undefined (field omitted)
     */
    openaiPromptCacheKey?: string
    /**
     * Anthropic only: `"1h"` requests the 1-hour prompt cache (billed at a
     * higher write rate than the 5-minute one). `"5m"` or unset keeps the
     * default. Ignored by every other provider.
     *
     * @default "5m"
     */
    anthropicCacheTtl?: '5m' | '1h'
    /**
     * Opt in to the per-user key store (`~/.reactive-agents/keys`, shared with
     * `rax keys` and Cortex). Default off: without it the builder never reads the
     * store. Precedence: `apiKey` > the provider's env variable (for example
     * `ANTHROPIC_API_KEY`) > stored key, read once when `.withProvider()` runs.
     * The key is never logged and never included in `toConfig()` output. A stored
     * Ollama key is sent only to an https, non-loopback endpoint.
     */
    useStoredKey?: boolean
}

type ProviderConnection = Omit<WithProviderOptions, 'useStoredKey'>

/**
 * `connection` with the stored key for `provider` when the env has none
 * (`resolveProviderKey`: env wins without touching the store). A store that
 * cannot be read prints one builder notice naming the reason, never the key.
 */
const withStoredKey = (provider: ProviderName, connection: ProviderConnection): ProviderConnection => {
    if (!isKeyedProvider(provider)) {
        emitBuilderNotice(`withProvider("${provider}", { useStoredKey: true }): this provider has no stored key; option ignored.`)
        return connection
    }
    const resolved = resolveProviderKey(provider)
    if (resolved.source === 'stored') return { ...connection, apiKey: resolved.apiKey }
    if (resolved.source === 'none' && resolved.reason !== 'no-key') {
        const detail = resolved.message === undefined ? '' : `: ${resolved.message}`
        emitBuilderNotice(`withProvider("${provider}", { useStoredKey: true }): stored key not used (${resolved.reason}${detail}).`)
    }
    return connection
}


/**
 * Register a local agent as a callable tool for real sub-agent delegation.
 *
 * The sub-agent runs in an isolated context with its own reasoning loop.
 * It inherits the parent's provider and model by default but can override them.
 * Sub-agents do NOT automatically inherit the spawn-agent tool.
 *
 * The sub-agent runs under the parent's `.withTools({ maxCallsPerTool })` caps.
 * `agent.maxCallsPerTool` is merged over them, and the sub-agent's cap wins for
 * the same tool name. A cap that is not a positive integer throws
 * `ToolsOptionError`, as it does in `.withTools()`.
 *
 * @param name - Name of the tool (how the LLM invokes it)
 * @param agent - Sub-agent configuration
 * @returns `this` for chaining
 */
export const applyWithAgentTool = (
    state: BuilderState,
    name: string,
    agent: NonNullable<AgentToolOptions['agent']>,
) => {
    const badCaps = agent.maxCallsPerTool ? invalidMaxCallsPerTool(agent.maxCallsPerTool) : []
    if (badCaps.length > 0) {
        throw new ToolsOptionError({
            option: "maxCallsPerTool",
            message:
                `withAgentTool("${name}", { maxCallsPerTool }): caps must be positive integers; invalid for ` +
                `${badCaps.map((n) => `'${n}'`).join(", ")}.`,
        })
    }
    if (agent.persona) validatePersona(agent.persona, `withAgentTool("${name}").persona`)
    // A JSON Schema `parameters` is refused here when the validator cannot
    // check it, not on the first call.
    if (agent.parameters && !Array.isArray(agent.parameters)) compileSubAgentInputCheck(name, agent.parameters as JsonSchemaObject)
    state._agentTools.push({ name, agent })
}


/**
 * Allow this agent to dynamically spawn sub-agents at runtime via the `spawn-agent` tool.
 *
 * Sub-agents run in a clean context window (no parent history) using the parent's provider
 * and model by default. The parent LLM can generate parameters to steer spawned agents.
 * Recursion depth is capped at 3; spawned agents do NOT inherit the spawn-agent tool
 * unless explicitly given it.
 *
 * @param options - Optional configuration
 * @param options.maxIterations - Max iterations for spawned agents (default: inherits parent's cap)
 * @param options.maxRecursionDepth - Max recursion depth for nested spawning (default: 3)
 * @param options.model - Model sub-agents run on when the spawn call names none (default: the parent's; same provider)
 * @param options.allowedModels - Models the parent's LLM may pick per spawn via a `model` argument. Unset: it cannot choose; a model outside the list is refused and the refusal is returned to the parent's LLM
 * @param options.tools - `{ allow, deny }` tool access for sub-agents. Deny always wins; allow narrows the parent's permitted set (empty allow = no tools); the parent LLM's per-spawn `tools` can only narrow further. A refused or dropped tool is reported to the parent's LLM
 * @param options.timeoutMs - Tool timeout in ms for a blocking `spawn-agent` / `spawn-agents` call, parent and nested children (default: tools defaults, 600s / 900s)
 * Children are only told about `spawn-agent`/`spawn-agents` when they are really registered for them (nesting needs `maxRecursionDepth`, and the policy must permit them).
 * @returns `this` for chaining
 */
export const applyWithDynamicSubAgents = (state: BuilderState, options?: DynamicSubAgentOptions) => {
    state._allowDynamicSubAgents = true
    state._dynamicSubAgentOptions = options
}


/**
 * Register a remote A2A agent as a callable tool for distributed agent networks.
 *
 * The tool invocations are sent as JSON-RPC 2.0 POST requests to the remote agent's
 * endpoint. Responses are unpacked and returned to the parent agent.
 *
 * @param name - Name of the tool (how the LLM invokes it)
 * @param remoteUrl - Base URL of the remote A2A agent (e.g., `http://localhost:8000`)
 * @returns `this` for chaining
 */
export const applyWithRemoteAgent = (state: BuilderState, name: string, remoteUrl: string) => {
    state._agentTools.push({ name, remoteUrl })
}
