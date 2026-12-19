---
title: ReactiveAgentBuilder
type: reference
description: Method-by-method reference for the ReactiveAgentBuilder - signatures, option shapes and behavior.
topic: config-reference
related:
  - reference/configuration
  - reference/cheatsheet
  - cookbook/builder-stacks
---
The `ReactiveAgentBuilder` is the primary entry point for creating agents. It provides a fluent API for composing capabilities. This page is the **method reference**: signatures, option shapes and what each method does. For the defaults table, environment variables and the declarative `createAgent(config)` form, see [Configuration](/reference/configuration/).

:::tip[Guided stacks]
For copy-paste **recipe chains** (minimal LLM, ReAct + tools, memory, streaming, serialization), see [Common builder stacks](/cookbook/builder-stacks/). For defaults and env vars in one table, see [Configuration](/reference/configuration/).
:::

:::note[Composition order: prefer `HarnessProfile` presets]
Per architecture model §11.1, the canonical composition order is:

1. **`HarnessProfile.lean()/balanced()/intelligent()`** — primary. One
   line that composes the registry's default-on capability set.
2. **`.compose(harness => ...)`** — advanced. For users overriding
   specific tags / phases / hooks.
3. **`.withX()` methods** — backward compatible and fully supported.
   Each composes cleanly with presets; reach for a preset when you want
   the whole default-on set in one line, or `.compose(...)` for a
   precise chokepoint. No breaking changes.

```typescript
import { ReactiveAgents, HarnessProfile } from 'reactive-agents'

const agent = await ReactiveAgents.create()
  .withName('research-agent')
  .withProvider('anthropic')
  .withProfile(HarnessProfile.balanced())  // ← canonical entry
  .withTools({ builtins: true })
  .build()
```
:::

## Jump to section

The builder reference is split by concern. Pick the family you are configuring; the generated table below lists every method and the config key it sets.

| I am configuring... | Page | Methods |
| ------------------- | ---- | ------- |
| Identity, model, provider, profile | [Core, model and profiles](/reference/builder-api/core-and-model/) | `withName`, `withAgentId`, `withPersona`, `withSystemPrompt`, `withEnvironment`, `withModel`, `withThinking`, `withProvider`, `withProfile`, `withHarness`, `withPrompts` |
| Reasoning, tools, skills, file access | [Reasoning, tools and skills](/reference/builder-api/reasoning-and-tools/) | `withReasoning`, `withTools` (incl. `workspace`, `additionalRoots`), `withRequiredTools`, `withMetaTools`, `withSkills` |
| Memory, learning, documents | [Memory, learning and context](/reference/builder-api/memory-and-context/) | `withMemory`, `withLearning`, `withExperienceLearning`, `withDebrief`, `withMemoryConsolidation`, `withDocuments`, `withTaskContext` |
| Guardrails, verification, approval | [Safety, quality and approval](/reference/builder-api/safety-and-quality/) | `withGuardrails`, `withKillSwitch`, `withContract`, `withVerification`, `withJudgment`, `withGrounding`, `withOutputSchema`, `withApprovalPolicy`, `withDurableRuns` |
| Iteration limits, cost, resilience | [Limits, cost and resilience](/reference/builder-api/limits-cost-resilience/) | `withMaxIterations`, `withTimeout`, `withRetryPolicy`, `withCostTracking`, `withBudget`, `withModelRouting`, `withCircuitBreaker`, `withRateLimiting`, `withFallbacks` |
| Observability, hooks, tests | [Observability, lifecycle and testing](/reference/builder-api/observability-and-lifecycle/) | `withObservability`, `withCortex`, `withStreaming`, `withLogging`, `withTracing`, `withHealthCheck`, `withAudit`, `withHook`, `withTestScenario` |
| Sub-agents, A2A, MCP, gateway | [Multi-agent, MCP and gateway](/reference/builder-api/integrations/) | `withA2A`, `withAgentTool`, `withDynamicSubAgents`, `withRemoteAgent`, `withMCP`, `withGateway`, `withChannels`, `withLayers` |
| The built agent | [Running and streaming](/reference/builder-api/agent-runtime/), [Chat, sessions and run control](/reference/builder-api/agent-sessions-and-control/) | `run`, `runStream`, `chat`, `session`, `resumeRun`, `approveRun`, `health`, `cancel` |
| What a run returns | [AgentResult and debrief](/reference/builder-api/agent-result/) | `AgentResult`, `AgentDebrief`, `terminatedBy` |
| Building and the factory | this page: [factory](#reactiveagents-factory), [build methods](#build-methods), [full example](#full-example) | factory: `ReactiveAgents.create`, `quick`, `fromConfig`, `fromJSON`; builder instance methods: `build`, `buildEffect`, `runOnce` |

## Method ↔ config correspondence

Every builder method and the `AgentConfig` key(s) it sets. `config` methods are
expressible declaratively via [`createAgent(config)`](/reference/configuration/);
`overlay` methods are code-only (functions/secrets/registries) with the reason
recorded. This table is **generated** from the single source
(`AgentConfigSchema` + the builder prototype) — see the [Configuration
reference](/reference/configuration/) for the declarative field list.

<!-- BEGIN GENERATED: builder-method-reference (via `bun run docs:gen:api` — DO NOT EDIT BY HAND) -->

| Method | Config key(s) | Kind | Description |
| --- | --- | --- | --- |
| `withA2A` | _overlay — multi-agent transport topology primitive (not data)_ | overlay | Agent-to-Agent server. |
| `withAdaptiveHarness` | `adaptiveHarness` | config | Adaptive harness / policy compiler. |
| `withAgentId` | `agentId` | config | Stable agent identifier. |
| `withAgentTool` | `agentTools` | config | Register a sub-agent as a tool. |
| `withApprovalPolicy` | `approvalPolicy` | config | Human-in-the-loop tool approval gate. |
| `withAudit` | `features.audit` | config | Per-tool-call rationale auditing. |
| `withBehavioralContracts` | _overlay — behavioral-contract overlay (folds into withContract)_ | overlay | Behavioral contracts. |
| `withBudget` | `budget` | config | Declarative token/cost budget caps. |
| `withCalibration` | `calibration` | config | Model calibration mode + opt-in learned/community tiers. |
| `withChannels` | `channelRoutes` | config | Messaging channels and routes. |
| `withCircuitBreaker` | `circuitBreaker` | config | Circuit-breaker thresholds (false disables). |
| `withContextProfile` | _overlay — cross-field side-effect profile (not orthogonal data)_ | overlay | Context window profile. |
| `withContract` | _overlay — behavioral-contract overlay (not JSON data)_ | overlay | Behavioral contract. |
| `withCortex` | _overlay — Cortex desk integration — observability alias (see withObservability({cortex}))_ | overlay | Emit events to a Cortex desk. |
| `withCostTracking` | `costTracking`, `features.costTracking` | config | Cost budget caps. |
| `withCustomTermination` | _overlay — carries a termination predicate (folds into withReasoning)_ | overlay | Custom termination predicate. |
| `withDebrief` | `debrief` | config | Synthesize and store a post-run debrief (default: follows memory). |
| `withDocuments` | `documents` | config | RAG document ingestion. |
| `withDurableRuns` | `durableRuns` | config | Crash-resume durable execution. |
| `withDynamicPricing` | _overlay — pricing overlay (folds into withCostTracking)_ | overlay | Dynamic pricing overlay. |
| `withDynamicSubAgents` | `dynamicSubAgents` | config | Dynamic sub-agent spawning. |
| `withEnvironment` | _overlay — carries secrets/env (never serialized)_ | overlay | Environment secrets. |
| `withErrorHandler` | _overlay — carries an error-handler function (not JSON)_ | overlay | Custom error handler. |
| `withEvents` | _overlay — carries an event stream/callback (folds into withObservability)_ | overlay | Event stream sink. |
| `withExperienceLearning` | `memory.experienceLearning` | config | Learn from prior-run experience summaries. |
| `withFabricationGuard` | `fabricationGuard` | config | Fabrication-guard mode (off/warn/block). |
| `withFallbacks` | `fallbacks` | config | Provider/model fallbacks. |
| `withGateway` | `gateway` | config | Gateway (cron/webhook/access-control) config. |
| `withGrounding` | `grounding` | config | Opt-in numeric evidence grounding. |
| `withGuardrails` | `guardrails`, `features.guardrails` | config | Injection/PII/toxicity guardrails. |
| `withHarness` | _overlay — compose-power-tier harness injection (not data)_ | overlay | Inject a composed harness. |
| `withHealthCheck` | `features.healthCheck` | config | Enable agent.health() probes. |
| `withHook` | _overlay — carries a lifecycle callback function (not JSON)_ | overlay | Lifecycle hook. |
| `withJudgment` | _overlay — code-only_ | overlay | Configure judgment. |
| `withKillSwitch` | `features.killSwitch` | config | Emergency stop / terminate control. |
| `withLayers` | _overlay — Effect Layer DI escape hatch (not data)_ | overlay | Provide custom Effect layers. |
| `withLazyValidation` | _overlay — no schema field (folds into withVerification timing)_ | overlay | Lazy output validation. |
| `withLeanHarness` | _overlay — cross-field profile patch — use withProfile(lean())_ | overlay | Lean-harness mode. |
| `withLearning` | `memory`, `skillPersistence` | config | Compounding-intelligence bundle (memory + skill persistence). |
| `withLlmTimeout` | `execution.llmTimeoutMs` | config | LLM request timeout (ms). |
| `withLogging` | `logging` | config | Structured logging config. |
| `withLongHorizon` | `horizonProfile` | config | Long-horizon guard profile. |
| `withMCP` | `mcpServers` | config | Connect MCP servers. |
| `withMaxIterations` | `execution.maxIterations` | config | Iteration cap. |
| `withMemory` | `memory`, `features.memory` | config | Enable memory layers + tier/dbPath/capacity/experienceLearning/consolidation. |
| `withMemoryConsolidation` | `memory.memoryConsolidation` | config | Background memory consolidation/decay/prune. |
| `withMetaTools` | `metaTools` | config | Conductor's-suite meta-tools. |
| `withMinIterations` | `execution.minIterations` | config | Continue until the run reaches N kernel turns (the unit metadata.iterations reports). |
| `withModel` | `model`, `thinking`, `temperature`, `maxTokens`, `numCtx`, `cacheTtl`, `cacheSystemPrompt` | config | Model id + params (thinking/temperature/maxTokens/numCtx/cacheTtl/cacheSystemPrompt). |
| `withModelPricing` | `pricingRegistry` | config | Custom model pricing registry. |
| `withModelRouting` | `modelRouting` | config | Cost-aware model routing. |
| `withName` | `name` | config | Agent name. |
| `withObservability` | `observability`, `features.observability` | config | Observability umbrella (verbosity/live/cortex/tracing/logging/costs/…). |
| `withOpenInference` | _overlay — code-only_ | overlay | Configure open inference. |
| `withOutputSchema` | `outputSchema`, `outputSchemaOptions` | config | Typed structured output (Effect, Standard or JSON Schema; saved as JSON Schema). |
| `withOutputValidator` | _overlay — carries a validator function (folds into withVerification)_ | overlay | Custom output validator. |
| `withPersona` | `persona` | config | Role/tone/instructions persona. |
| `withPolicy` | _overlay — code-only_ | overlay | Configure policy. |
| `withProfile` | `profile` | config | Preset baseline capability profile. |
| `withPrompts` | `features.prompts` | config | Register custom prompt templates. |
| `withProvider` | `provider` | config | LLM provider. |
| `withRateLimiting` | `rateLimiting` | config | Outbound LLM rate limiting. |
| `withReactiveIntelligence` | `reactiveIntelligence`, `features.reactiveIntelligence` | config | Reactive intelligence posture. |
| `withReasoning` | `reasoning`, `features.reasoning` | config | Reasoning strategy + options. |
| `withReceiptSigning` | _overlay — carries a private signing key (secret, never serialized)_ | overlay | Ed25519 receipt signing. |
| `withRemoteAgent` | `agentTools` | config | Register a remote agent. |
| `withReplayLLM` | _overlay — deterministic replay test rig (not data)_ | overlay | Replay recorded LLM responses. |
| `withRequiredTools` | `requiredTools` | config | Tools that must be called before success. |
| `withRetryPolicy` | `execution.retryPolicy` | config | LLM retry policy (maxRetries/backoff). |
| `withSelfImprovement` | `features.selfImprovement` | config | Enable self-improvement loop. |
| `withSkillPersistence` | `skillPersistence` | config | Persist evolved skills across runs. |
| `withSkills` | `skills` | config | Living SKILL.md directories. |
| `withStallPolicy` | `stallPolicy` | config | Stall/no-progress escalation policy. |
| `withStreaming` | `features.streaming` | config | Enable event streaming. |
| `withStrictValidation` | `execution.strictValidation` | config | Strict output validation. |
| `withSystemPrompt` | `systemPrompt` | config | System prompt. |
| `withTaskContext` | `taskContext` | config | Background key/value facts for reasoning. |
| `withTestScenario` | _overlay — test-scenario rig (not data)_ | overlay | Load a test scenario. |
| `withThinking` | `thinking` | config | Extended thinking: on/off, effort, token budget. |
| `withTimeout` | `execution.timeoutMs` | config | Run timeout (ms). |
| `withToolIntent` | _overlay — code-only_ | overlay | Configure tool intent. |
| `withTools` | `tools`, `features.tools` | config | Tools layer + allowed/focused/adaptive/terminal/required options. |
| `withTracing` | _overlay — trace persistence — observability alias (see withObservability({tracing}))_ | overlay | JSONL trace persistence. |
| `withUserInteraction` | `userInteraction` | config | Agent-initiated user interaction (request_user_input). |
| `withVerification` | `verification`, `features.verification` | config | Verification package (entropy/nli/thresholds/useLLMTier/onReject). |
| `withVerificationStep` | `verificationStep` | config | Single post-answer reflect pass. |

<!-- END GENERATED: builder-method-reference -->

## `ReactiveAgents` factory

| API                                 | Description                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------- |
| `ReactiveAgents.create()`           | New empty builder (defaults: `name: "agent"`, `provider: "test"`).               |
| `ReactiveAgents.quick(options?)`    | Async — resolve provider + model + `maxIterations` from the environment and `build()` a ready-to-run agent in one call. |
| `ReactiveAgents.fromConfig(config)` | Async — rebuild a builder from an `AgentConfig` object (`agentConfigToBuilder`). |
| `ReactiveAgents.fromJSON(json)`     | Async — parse JSON → validate → same as `fromConfig`.                            |

```typescript
import { ReactiveAgents } from 'reactive-agents'
// or: import { ReactiveAgents } from "@reactive-agents/runtime";

const builder = ReactiveAgents.create()
```

### `ReactiveAgents.quick()`

The two-line first-touch entry point — returns a **built `ReactiveAgent`**, not a builder:

```typescript
const agent = await ReactiveAgents.quick()
const result = await agent.run('Say hello')
```

Every field resolves from an environment variable, then a sensible default, so `quick()` with no arguments works out of the box:

<!-- docs-skip-typecheck -->
```typescript
interface QuickOptions {
    provider?: ProviderName // Default: REACTIVE_AGENTS_PROVIDER, else the first of anthropic/openai/gemini/groq/xai whose key is present, else "ollama"
    model?: string          // Default: REACTIVE_AGENTS_MODEL, else the provider's default model
    maxIterations?: number  // Default: REACTIVE_AGENTS_MAX_ITERATIONS, else 10
}
```

A misconfigured environment (e.g. missing key) warns at build and surfaces a clean typed error at `run()` time; use `ReactiveAgents.create()....withStrictValidation()` when you want a hard failure at build instead.

### Agent as Data (`toConfig` / serialization)

On a configured builder:

-   **`toConfig()`** → `AgentConfig` (plain object, JSON-serializable except documented exceptions).
-   Use **`agentConfigToJSON`** / **`agentConfigFromJSON`** from **`reactive-agents`** or **`@reactive-agents/runtime`** for string round-trips.
-   **MCP secrets never appear in `toConfig()`.** Every MCP `env` and `headers` value, every secret stdio arg (the value after `--api-key`, the part after `--token=`, a string with a known key prefix such as `sk-` or `ghp_`) and any arg that repeats one of the server's secret values reads `[redacted:NAME]`, where `NAME` is the environment variable an export would use (`[redacted:API_KEY]`, `[redacted:MCP_GITHUB_AUTHORIZATION]`). An endpoint loses its userinfo and credential query parameters, and a [secret path segment](#url-secrets-redacturlsecrets) reads `[redacted]`. The code-only OAuth `auth` object and `tokenStore` are dropped (`auth: false` stays). Names, commands and other args stay, so the config still shows what the agent connects to. To build from such a config, supply the secrets again. [`agentConfigToSource`](#config-as-code-agentconfigtosource) and [`agentConfigToAgentSpec`](/reference/agent-file/#secrets) turn each marker back into an environment reference. Values shorter than 8 characters are not matched by content. A secret that appears only in a positional arg, with no `env`, header or flag copy and no known key prefix, cannot be recognized, and neither can a URL path token the [path rule](#url-secrets-redacturlsecrets) misses.

### Portable agent file (`agentConfigToAgentSpec` / `loadAgentFile`)

An agent saved as an [Open Agent Spec](https://github.com/oracle/agent-spec) `Agent` JSON document. Secrets are never written. The format, field mapping and limits are on [Portable Agent File](/reference/agent-file/).

| Export | Signature | Notes |
| ------ | --------- | ----- |
| `agentConfigToAgentSpec` | `(config: AgentConfig, options?: { tools?, llmUrl? }) => AgentSpecAgent` | Pure. `tools` declares code tools as `ServerTool` entries; `llmUrl` is written to `llm_config.url`. |
| `agentConfigFromAgentSpec` | `(doc: unknown, options?: { env?, allowEnv?, allowTelemetry? }) => Effect<AgentSpecImport, AgentSpecError>` | `env` resolves secret references (default: empty). A reference reads only the name its field allows; `allowEnv` lists extra names it may read. Telemetry and a Cortex URL from the file are left out unless `allowTelemetry: true` (see [Telemetry and Cortex reporting](/reference/agent-file/#telemetry-and-cortex-reporting)). |
| `loadAgentFile` | `(path: string, options?: { env?, allowEnv?, allowTelemetry? }) => Effect<AgentSpecImport, AgentSpecError \| AgentFileReadError>` | Reads an Agent Spec JSON document or a plain `AgentConfig` JSON. `env` defaults to `process.env`. `allowTelemetry` works the same in both formats. |
| `readAgentFileValue` | `(value: unknown, options?: { env?, allowEnv?, allowTelemetry? }) => Effect<AgentSpecImport, AgentSpecError>` | Reads an already-parsed agent file (Agent Spec or plain `AgentConfig`) with the same rules as `loadAgentFile`. Secrets resolve only from `env` (default: empty). |
| `dropUntrustedTelemetry` | `(config, options?: { allowTelemetry? }) => { config, droppedTelemetry }` | Pure. Removes the settings that send run data off the machine from a config you did not write; for apps that import configs of their own. |
| `telemetrySettingsLeavingMachine` | `(config: unknown) => TelemetrySettingPath[]` | Pure. Lists those settings (`"reactiveIntelligence.telemetry"`, `"observability.cortex"`) without changing anything. |
| `AgentSpecError` | tagged error with `reason` | `"unsupported-component"`, `"unsupported-version"`, `"unsupported-format"` or `"invalid-document"`. |
| `AgentFileReadError` | tagged error with `path` | The file could not be read. |
| `AGENT_SPEC_VERSION` | `"26.1.2"` | The `agentspec_version` the writer writes. |

`AgentSpecImport` carries `config`, `format`, `requiredTools`, `missingSecrets`, `resolvedEnv` (the environment names that were read), `ignored`, `droppedTelemetry` (the telemetry and Cortex settings left out) and `llmUrl`. `AGENT_SPEC_MAX_READ_VERSION`, `AGENT_SPEC_METADATA_KEY`, `AGENT_SPEC_METADATA_VERSION` and `AgentSpecAgentSchema` are exported too. Every name in this table imports from `reactive-agents`.

### Config as code (`agentConfigToSource`)

`agentConfigToSource(config, options?)` prints the TypeScript builder chain for an `AgentConfig`. It reads the same call list as `fromConfig()` (`agentConfigToBuilderCalls(config)`, an ordered `{ method, args }[]`), so the printed code builds the same agent: evaluating it and calling `toConfig()` gives back the original config.

```typescript
import { agentConfigToSource } from "reactive-agents";

agentConfigToSource({ name: "helper", provider: "anthropic", execution: { maxIterations: 5 } });
// import { ReactiveAgents } from "reactive-agents";
//
// export const agent = await ReactiveAgents.create()
//   .withName("helper")
//   .withProvider("anthropic")
//   .withMaxIterations(5)
//   .build();
```

| Option       | Default             | Effect                                                             |
| ------------ | ------------------- | ------------------------------------------------------------------ |
| `format`     | `"module"`          | `"module"` adds the import and `export const`; `"expression"` prints only the chain. |
| `importFrom` | `"reactive-agents"` | Package the `import` line names.                                   |
| `build`      | `true`              | `false` stops the chain before `.build()` (exported as `builder`). |

Secrets are never printed. MCP `env` values become `process.env.<KEY>`, MCP `headers` become `process.env.MCP_<SERVER>_<HEADER>`, and strings under secret-named keys (`apiKey`, `api_key`, `clientSecret`, `privateKey`, `token`, `password`, `credentials`, ...), URLs with credentials and secret MCP stdio args become an upper-snake name from where they sit (a gateway webhook `secret` on `/hook` prints as `process.env.GATEWAY_HOOK_SECRET`, and a credential-bearing `.withRemoteAgent(name, url)` URL as `process.env.AGENTTOOLS_<NAME>_REMOTEURL`). The full rules are under [Secrets](/reference/agent-file/#secrets) on the agent file page. Set those variables before running the code. Two config keys print differently: `profile` prints as `.withProfile(HarnessProfile.<name>())`, and `outputSchemaOptions` prints as a comment, because the schema object is code-only. Code-only builder options (hooks, custom tools, layers) have no `AgentConfig` field, so they are not printed.

### URL secrets (`redactUrlSecrets`)

Every config export (`toConfig()`, `agentConfigToSource`, `agentConfigToAgentSpec`) uses one rule for credentials in an http(s) or ws(s) URL. `redactUrlSecrets(url, { placeholder? })` from `@reactive-agents/runtime` is that rule as a pure function, so a host can scrub URLs in its own exports. It returns `{ value, redacted }`: userinfo removed, each secret path segment and credential query value replaced by the placeholder (default `[redacted]`). A string that is not such a URL comes back unchanged.

```typescript
import { redactUrlSecrets } from "@reactive-agents/runtime";

redactUrlSecrets("https://mcp.example/v1/sk-abc123/mcp?token=t0k&team=core");
// { value: "https://mcp.example/v1/[redacted]/mcp?token=[redacted]&team=core", redacted: true }
redactUrlSecrets("https://api.notion.com/v1/pages/59833787-2cf9-4fdf-8782-e53db20768a5");
// unchanged, redacted: false
```

A query parameter is secret when its name contains `token`, `key`, `secret`, `password` (or `passwd`), `auth`, `sig` or `credential` (any case). A path segment is secret when it:

- starts with a known key prefix (`sk-`, `ghp_`, `github_pat_`, `glpat-`, `xoxb-`, `AKIA`, `AIza`, `hf_`, `npm_`, ...) or matches one of the log redaction patterns (`defaultRedactors` from `@reactive-agents/observability`);
- comes anywhere after a credential word segment (`token`, `secret`, `key`, `apikey` or `api-key`, `access-token`, `bearer`, `password`, `sig`, `signature`, `webhook`, `hooks`; plurals too, any case), whatever its shape, unless it is the last segment and names a transport (`sse`, `mcp`, `message`, `messages`, `stream`, `events`, `rpc`, `ws`). So `/hooks/abc/def` redacts both segments and `/api/token/abcdef/sse` redacts `abcdef` and keeps `sse`. A credential word that ends the path (`/oauth/token`) is kept;
- comes after `auth` and is not a plain lower-case word, so `/auth/callback` keeps `callback`;
- is long and opaque: 20 or more letters, digits, `_` and `-`, mixing at least two of lower case, upper case and digits, and not made only of words, numbers or lower-case hex.

A URL cannot be read for "is this a secret", so the rule is a narrow heuristic that keeps resource paths readable: UUIDs, hex ids, commit SHAs, dated slugs (`release-notes-2024-01-15`) and CamelCase names stay. After a credential word the rule fails closed: it also hides harmless segments (`/v1/keys/list` loses `list`), because an over-redacted export is acceptable and a leak is not. The trade-off is what it misses: a token under 20 characters with no key prefix and no credential word before it, a token made only of lower-case hex or words with no credential word before it, a plain lower-case word after `auth`, and a final segment after a credential word that is spelled like a transport name. Keep such secrets in a header or an `env` value instead of the URL.

## Builder methods

All chain methods return `this` unless noted. Each method family is documented on its own page; use [Jump to section](#jump-to-section).

## Optional features

The optional `.withX()` methods used to be one table on this page. They now live with their concern: [reasoning and tools](/reference/builder-api/reasoning-and-tools/), [memory and context](/reference/builder-api/memory-and-context/), [safety, quality and approval](/reference/builder-api/safety-and-quality/), [limits, cost and resilience](/reference/builder-api/limits-cost-resilience/), [observability and lifecycle](/reference/builder-api/observability-and-lifecycle/) and [multi-agent, MCP and gateway](/reference/builder-api/integrations/). The generated [method and config table](#method--config-correspondence) lists every method in one place.

## Build Methods

`build()`, `buildEffect()` and `runOnce()` are instance methods on the builder returned by `ReactiveAgents.create()`. They are not static methods on `ReactiveAgents`.

### `build()`

<!-- docs-skip-typecheck -->
```typescript
async build(): Promise<ReactiveAgent>
```

Creates the agent, resolving the full Layer stack. Returns a `ReactiveAgent` instance.

### `buildEffect()`

<!-- docs-skip-typecheck -->
```typescript
buildEffect(): Effect.Effect<ReactiveAgent, Error>
```

Creates the agent as an Effect for composition in Effect programs.

### `runOnce(input: TaskInput): Promise<AgentResult>`

Builds the agent, runs a single task, disposes all resources, and returns the result — in one call. Use this for one-shot scripts where you don't need to hold a reference to the agent. From 0.20.1 it takes the same input as `agent.run()` (a string or a multimodal `TaskInput`) and returns the same result, including the typed `object` when an output schema is set.

```typescript
const result = await ReactiveAgents.create()
    .withProvider('anthropic')
    .withReasoning()
    .runOnce('Summarize the README in one paragraph')

console.log(result.output)
// Resources are already cleaned up
```

## Full Example

<!-- docs-skip-typecheck -->
```typescript
import { ReactiveAgents } from "reactive-agents";
import { Effect } from "effect";

// await using — agent is disposed automatically when this block exits
await using agent = await ReactiveAgents.create()
  .withName("research-assistant")
  .withProvider("anthropic")
  .withModel("claude-sonnet-4-6")
  .withPersona({
    role: "CRISPR Research Specialist",
    background: "Expert in gene editing and molecular biology",
    instructions: "Provide detailed technical analysis with citations",
    tone: "professional",
  })
  .withMemory()
  .withReasoning({ defaultStrategy: "adaptive", adaptive: { enabled: true } })
  .withTools({ builtins: true })  // opt in to built-in tools (web search, file I/O, etc.)
  .withGuardrails()
  .withVerification()
  .withCostTracking()
  .withObservability()
  .withAudit()
  .withMaxIterations(15)
  .withHook({
    phase: "think",
    timing: "after",
    handler: (ctx) => {
      // think receives { phase, iteration, state } per kernel iteration
      if (!("metadata" in ctx)) {
        console.log(`Iteration ${ctx.iteration}, tokens: ${ctx.state.tokens}`);
      }
      return Effect.succeed(ctx);
    },
  })
  .build();

// Run a task
const result = await agent.run("Research the latest advances in CRISPR gene editing");
console.log(result.output);
// Billed total, incl. the background debrief and structured-output extraction calls.
// `complete` is false when a model had no known price; `usd` is then a lower bound.
const total = await result.totalCost?.();
if (total) console.log(`Cost: $${total.usd.toFixed(4)}${total.complete ? "" : " (lower bound)"}`);
console.log(`Tokens: ${result.metadata.tokensUsed}`);
console.log(`Strategy: ${result.metadata.strategyUsed}`);
// agent.dispose() is called automatically here
```
