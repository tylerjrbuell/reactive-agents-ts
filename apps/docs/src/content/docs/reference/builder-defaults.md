---
title: Builder Method Defaults
type: reference
description: 'Lookup of every builder method grouped by area, with its default; signatures and option types live in the Builder API reference'
topic: config-reference
related:
  - reference/configuration
  - reference/builder-api
  - reference/cheatsheet
---

# Builder Method Defaults

This page is the **lookup for builder defaults**: each fluent method, grouped by area, with what it does when you call it with no arguments or leave it out. For environment variables and the declarative `createAgent(config)` field list, see [Configuration Reference](/reference/configuration/). For method signatures, option types and per-method behavior, see the [ReactiveAgentBuilder reference](/reference/builder-api/). For ready-made chains, see [Common builder stacks](/cookbook/builder-stacks/).

## Builder Methods

### Core

| Method | Default | Description |
|--------|---------|-------------|
| `.withName(name)` | `"agent"` | Agent identifier used in logs and metrics |
| `.withProvider(provider)` | `"test"` | LLM provider: `"anthropic"` \| `"openai"` \| `"gemini"` \| `"groq"` \| `"xai"` \| `"ollama"` \| `"litellm"` \| `"test"` |
| `.withModel(model)` / `.withModel(model, params)` | Provider default | Model string, `ModelParams`, or a model string plus the other params; see below |
| `.withSystemPrompt(prompt)` | none | Custom system prompt prepended to all LLM calls |
| `.withPersona(persona)` | none | Structured persona: `{ name?, role?, background?, instructions?, tone?, traits?, responseStyle? }`; see below |
| `.withEnvironment(context)` | none | Extra `Record<string, string>` merged into system prompt (beyond built-in date/tz/platform) |
| `.withMaxIterations(n)` | `10` | Maximum reasoning loop iterations before stopping |
| `.withTimeout(ms)` | none | Per-execution timeout in milliseconds |
| `.withStrictValidation()` | off | Missing API keys / mismatches become build errors |
| `.withRetryPolicy({ maxRetries, backoffMs })` | `maxRetries: 0` | Transient LLM retries |
| `.withErrorHandler(fn)` | none | Observe-only callback when `run()` fails |

- `.withModel()` takes a model string, `ModelParams` (`model`, `thinking?`, `temperature?`, `maxTokens?`, `numCtx?`, `cacheTtl?`), or a model string plus the other params, e.g. `.withModel("qwen3:14b", { numCtx: 32768 })` or `.withModel("claude-sonnet-4-6", { cacheTtl: "1h" })`. Unknown keys throw `ModelOptionError`. `numCtx` pins the exact provider context window (Ollama `num_ctx`); it is also a top-level `AgentConfig` field.
- `.withPersona()`: `traits` is a string array rendered as `Traits: a, b`; `responseStyle` is `"prose"` \| `"bullet-points"` \| `"structured"`. Other values throw `PersonaOptionError`.

From 0.20.1 a `.withProvider()` name outside this list makes `build()` reject with `BuildValidationError` in every validation mode; the failure names the value, the nearest valid name and the valid providers. See [Troubleshooting](/guides/troubleshooting/#unknown-provider-name).

### Reasoning

| Method | Default | Description |
|--------|---------|-------------|
| `.withReasoning(options?)` | disabled | Strategies, Intelligent Context Synthesis, strategy switching, `adaptive`, per-strategy bundles; see below |

`.withReasoning()` options include `synthesis`, `synthesisModel`, strategy switching, `adaptive` and per-strategy bundles (a bundle may include e.g. `kernelMaxIterations` on `reflexion`). See [Reasoning](/guides/reasoning/) and [Builder API](/reference/builder-api/).

### Tools & context

<div class="api-entries">

#### `.withTools(options?)`

*Default:* disabled

`{ tools?` (custom defs + **Effect** handlers), `resultCompression?`, `allowedTools?`, `adaptive?` }

#### `.withDocuments(docs, { store? })`

*Default:* none

`DocumentSpec[]` ingested at build into the agent's own store; retrieval via the unified `find` meta-tool. `store` (from `createDocumentStore()`) shares one store across agents

#### `.withRequiredTools(config)`

*Default:* none

`{ tools?, adaptive?, maxRetries? }`

#### `.withMCP(config | catalogName)`

*Default:* none

Hand-written config: `{ name, transport, command?, args?, endpoint?, headers?, env?, cwd?, auth?, tokenStore? }`. `auth` runs OAuth 2.1 for `streamable-http`/`sse` servers (startup error on `stdio`); default `tokenStore` is a permissioned file store under `~/.reactive-agents/mcp-auth`. `interactive` inside `auth` defaults to `false`. See [Builder API](/reference/builder-api/) transport table and the [MCP OAuth guide](/guides/tools/mcp-oauth/). One-time interactive login: `rax mcp login <name>`. **Or** a catalog `string`/`string[]`/`(name, { registry?, env?, volumes?, requireApproval? })` — resolved via a pluggable `MCPRegistry` at `.build()` time (Docker Hub's `mcp/*` namespace is the first registry; `requireApproval` defaults `true`, gated by a local digest-keyed approval store). See the [Tools guide's Docker Hub MCP catalog section](/guides/tools/mcp-tools/#registry-resolved-servers-docker-hub-with-more-registries-planned).

#### `.withMetaTools(config?)`

*Default:* on with tools

Conductor suite; pass `false` to disable defaults

</div>

### LLM resilience & pricing

| Method | Default | Description |
|--------|---------|-------------|
| `.withCircuitBreaker(config?)` | off until set | Provider circuit breaker (`failureThreshold`, `cooldownMs`, …) |
| `.withRateLimiting(config?)` | off until set | RPM / TPM / concurrency limits |
| `.withModelPricing(registry)` | none (bundled PriceBook snapshot) | Your $/1M rates per model: `{ input, output, cacheRead?, cacheWrite5m?, cacheWrite1h? }`; always wins. Declarative key `pricingRegistry` |
| `.withDynamicPricing(provider)` | none | Fetch price rows at build; never overrides `withModelPricing`; a failed fetch warns and falls back to the bundled snapshot unless `withStrictValidation()` |
| `.withFallbacks(chainOrConfig, options?)` | none | Ordered provider/model fallback chain (`[{ provider, model?, ... }]` or `{ providers?, chain?, failoverOnAuth?, failoverOnAllErrors? }`); fails over on rate-limit, quota, 5xx/network, timeout, and open circuit-breaker errors across `complete()`, pre-first-token `stream()`, `completeStructured()`, and `embed()` |

### Memory

| Method | Default | Description |
|--------|---------|-------------|
| `.withMemory(options?)` | disabled | Enable memory. No args = standard tier. Options: `{ tier: "standard" \| "enhanced" }` |
| `.withMemoryConsolidation(config?)` | disabled | Background memory intelligence: `{ threshold?, decayFactor?, pruneThreshold? }` |
| `.withExperienceLearning()` | disabled | Cross-agent tool-use pattern learning |
| `.withDebrief(enabled?)` | follows `.withMemory()` | Synthesize and store a post-run debrief. `.withDebrief()` turns it on with memory off (only the debrief table is opened); `.withDebrief(false)` turns it off with memory on. Config key `debrief` |

### Safety & control

| Method | Default | Description |
|--------|---------|-------------|
| `.withGuardrails(options?)` | disabled | Toggles: `{ injection?, pii?, toxicity? }` (default **true** each when enabled), plus `customBlocklist?` |
| `.withVerification(options?)` | disabled | Strategy toggles + thresholds (`passThreshold`, `hallucinationDetection`, …) |
| `.withKillSwitch()` | disabled | Pause / resume / stop / terminate |
| `.withBehavioralContracts(contract)` | none | Behavioral contract passed to guardrails layer |

### Cost & context

| Method | Default | Description |
|--------|---------|-------------|
| `.withCostTracking(options?)` | disabled | Budget enforcement (USD): `{ perRequest?, perSession?, daily?, monthly? }` |
| `.withContextProfile(profile)` | auto-detected | Model-adaptive context budgets / compaction — see [Context engineering](/guides/context-engineering/) |

### Observability & streaming

| Method | Default | Description |
|--------|---------|-------------|
| `.withObservability(options?)` | disabled | `{ verbosity?, live?, file?` (JSONL), `logPrefix?, logModelIO?, telemetry?, tracing? }` — `telemetry: true \| TelemetryConfig` is the entry point for run telemetry (privacy modes, default `{ mode: "isolated" }`) |
| `.withStreaming(options?)` | `"tokens"` | Default `agent.runStream()` density: `{ density?: "tokens" \| "full" }` |
| `.withLogging(config)` | none | Structured logs: level, format, `output` (console / file / stream), rotation |
| `.withAudit()` | disabled | Compliance audit logging |
| `.withEvents()` | — | Wire EventBus for `agent.subscribe()` |

### Metacognition & control

| Method | Default | Description |
|--------|---------|-------------|
| `.withSelfImprovement()` | disabled | Cross-task strategy outcome learning |
| `.withReactiveIntelligence(false)` | on | Pass `false` to disable the entropy/controller stack. Anonymous run telemetry is off by default; opt in with `{ telemetry: true }` or `REACTIVE_AGENTS_TELEMETRY=1` (see [Telemetry](/telemetry/)) |
| `.withReactiveIntelligence(options?)` | defaults | Entropy, controller, hooks — see [Reactive Intelligence](/features/reactive-intelligence/) |
| `.withHealthCheck()` | disabled | Exposes `agent.health()` |

### Sub-agents & A2A

| Method | Default | Description |
|--------|---------|-------------|
| `.withA2A(options?)` | `{ port: 3000 }` | Configures A2A server defaults (`port`, `basePath`); call `agent.serveA2A()` to serve |
| `.withAgentTool(name, config)` | none | Register a static sub-agent as a tool; see below |
| `.withDynamicSubAgents(options?)` | disabled | LLM-spawned sub-agents. Options: `maxIterations`, `maxRecursionDepth`, `model`, `allowedModels`, `tools`, `charter` (opt-in, default off; the ablation rejected it as default-on). See [Sub-agents](/guides/sub-agents/) |
| `.withRemoteAgent(name, url)` | none | Connect to a remote agent via A2A protocol |

`.withAgentTool()`: optional `agent.parameters` (a `ToolParameter` array, or a JSON Schema object that is saved in `AgentConfig` as `agentTools[].agent.parameters`) lets the parent LLM pass structured per-invocation arguments (e.g. `repo`, `prNumber`) alongside the free-form `input`. A JSON Schema is checked on every call; a violation fails the call with `SubAgentInputError`.

### Gateway

| Method | Default | Description |
|--------|---------|-------------|
| `.withGateway(options?)` | disabled | Persistent autonomous harness: `{ heartbeat?, crons?, webhooks?, policies?, accessControl? }` |

### Build, test & serialization

| Method | Default | Description |
|--------|---------|-------------|
| `.withTestScenario(turns)` | none | Deterministic **test** provider. `TestTurn[]` from `@reactive-agents/llm-provider`; forces `provider: "test"`. |
| `.withLayers(layers)` | none | Merge custom Effect `Layer`s into the runtime |
| `.withSkills(config?)` | disabled | Living skills, discovered per run: `{ paths?, activate?, global?, workspace? }`. No args = workspace dirs only; [choose which directories load](/guides/agent-skills/#choose-which-skill-directories-load) |
| `.toConfig()` / `ReactiveAgents.fromConfig()` / `fromJSON()` | — | **Agent as Data**: round-trip via `agentConfigToJSON` / `agentConfigFromJSON`; see below |
| `agentConfigToSource(config, options?)` | — | **Config as code** — print the `ReactiveAgents.create()…build()` TypeScript for a config; secrets print as `process.env.X` (see [Builder API](/reference/builder-api/#config-as-code-agentconfigtosource)) |
| `agentConfigToAgentSpec(config, options?)` / `loadAgentFile(path)` | — | **Portable agent file** — save a config as an Open Agent Spec JSON document and load it back; secrets are never written (see [Portable Agent File](/reference/agent-file/)) |
| `agentFn` / `pipe` / `parallel` / `race` | — | Promise-based multi-agent composition (see [Builder API](/reference/builder-api/)) |
| `agent.registerTool()` / `unregisterTool()` / `ingest()` | — | Runtime tool + RAG ingestion on built agents |

`.toConfig()` and `fromConfig()` / `fromJSON()` are exported from `reactive-agents` or `@reactive-agents/runtime`. MCP secrets read `[redacted:NAME]` in `toConfig()`; supply them again to build (see [Builder API](/reference/builder-api/#agent-as-data-toconfig--serialization)).
