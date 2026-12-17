---
title: LLM Providers
type: how-to
mixed: true
stability: stable
description: >-
  Multi-provider LLM support — Anthropic, OpenAI, Google Gemini, Groq, xAI,
  Ollama, LiteLLM, Bedrock, an AI SDK bridge, and custom providers.
sidebar:
  order: 4
topic: providers
updated: "0.18"
related:
  - features/amazon-bedrock
  - guides/local-models
  - reference/configuration
  - features/resilience
---

Reactive Agents supports multiple LLM providers through a unified `LLMService` interface. Switch providers with a single line — your agent code stays the same.

## Supported Providers

| Provider          | Models                                                  | Tool Calling | Streaming | Embeddings      | Prompt Caching  |
| ----------------- | ------------------------------------------------------- | :----------: | :-------: | :-------------: | :-------------: |
| **Anthropic**     | Claude Haiku 4.5, Claude Sonnet 4.6, Claude Opus 4.8    |     Yes      |    Yes    | No (use OpenAI) | Yes (explicit)  |
| **OpenAI**        | GPT-4o, GPT-4o-mini                                     |     Yes      |    Yes    |       Yes       | Yes (automatic) |
| **Google Gemini** | Gemini 2.0 Flash, Gemini 2.5 Flash, Gemini 2.5 Pro      |     Yes      |    Yes    |       No        | Yes (automatic) |
| **Groq**          | GPT-OSS 120B, GPT-OSS 20B, Qwen3.6 27B (Llama 3.3/3.1 deprecated by Groq 2026-08-16) |     Yes      |    Yes    |       No        | No              |
| **xAI**           | Grok 4, Grok 3                                           |     Yes      |    Yes    |       No        | Yes             |
| **Ollama**        | Any locally hosted model — see [Local Models Guide](/guides/local-models/) |     Yes      |    Yes    |       Yes       | No              |
| **LiteLLM**       | 40+ models via LiteLLM proxy                            |     Yes      |    Yes    |       No        | Depends         |
| **Amazon Bedrock** | Claude ([Bedrock guide](/features/amazon-bedrock/)) |     Yes      |    Yes    |       No        | Yes (explicit)  |
| **AI SDK**        | Any Vercel AI SDK v5/v6 model (`LanguageModelV2`/`V3`): Bedrock, Mistral, Azure ([bridge](/features/ai-sdk-bridge/)) |     Yes      |    Yes    |       No        | No              |
| **Test**          | Mock provider for testing (`withTestScenario`)          |     Yes\*    |    Yes\*  |       No        | No              |

\*The test provider advertises native tool calling so kernels exercise the same FC path as real providers; responses are still fully deterministic from your scenario.

## Configuration

Set your API key in `.env` and specify the provider:

<!-- docs-skip-typecheck -->
```typescript
import { ReactiveAgents } from "reactive-agents";

// Anthropic — canonical aliases pinned in capability.ts
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withModel("claude-sonnet-4-6")        // or "claude-haiku-4-5", "claude-opus-4-7"
  .build();

// OpenAI
const agent = await ReactiveAgents.create()
  .withProvider("openai")
  .withModel("gpt-4o")                   // or "gpt-4o-mini" for cost-routed work
  .build();

// Google Gemini
const agent = await ReactiveAgents.create()
  .withProvider("gemini")
  .withModel("gemini-2.5-flash")
  .build();

// Groq — OpenAI-compatible LPU inference (fast)
const agent = await ReactiveAgents.create()
  .withProvider("groq")
  .withModel("openai/gpt-oss-120b")
  .build();

// xAI — Grok models, OpenAI-compatible
const agent = await ReactiveAgents.create()
  .withProvider("xai")
  .withModel("grok-4.7")                 // the xAI default
  .build();

// Ollama (local) — Healing Pipeline repairs malformed tool calls from small models
const agent = await ReactiveAgents.create()
  .withProvider("ollama")
  .withModel("qwen3:14b")                // Best native FC at this size
  .withContextProfile({ tier: "local" })
  .build();

// LiteLLM proxy (40+ models)
const agent = await ReactiveAgents.create()
  .withProvider("litellm")
  .withModel("gpt-4o")
  .build();
```

From 0.20.1 an [unknown provider name](/guides/troubleshooting/#unknown-provider-name) such as `"antropic"` fails `build()` with `BuildValidationError` instead of running on Ollama.

### Dynamic Provider Configuration (any OpenAI-compatible endpoint)

`openai`, `groq`, `xai`, and `litellm` all speak the same OpenAI Chat
Completions wire protocol. `.withProvider(provider, config)` accepts an
optional second argument — `{ baseUrl, apiKey, headers }` — that overrides
that provider's endpoint at **runtime**, without predefining
`LITELLM_BASE_URL`/`OPENAI_API_KEY`/etc as env vars. Use it to point at:

- a **llama.cpp server**'s OpenAI-compatible `/v1` API
- **Deepseek**, or any other OpenAI-compatible model host
- a **LiteLLM proxy** running somewhere other than `localhost:4000`
- any endpoint that needs a **custom auth header** beyond a bearer token

```typescript
// llama.cpp server
{
  const agent = await ReactiveAgents.create()
    .withProvider("litellm", { baseUrl: "http://localhost:8080/v1" })
    .withModel("your-local-model")
    .build();
}

// Deepseek — direct via the openai adapter (same OpenAI-compatible dialect)
{
  const agent = await ReactiveAgents.create()
    .withProvider("openai", {
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: process.env.DEEPSEEK_API_KEY,
    })
    .withModel("deepseek-chat")
    .build();
}

// Custom auth header, e.g. an internal proxy requiring an org header
const agent = await ReactiveAgents.create()
  .withProvider("groq", {
    apiKey: process.env.GROQ_API_KEY,
    headers: { "X-Org-Id": "acct_123" },
  })
  .build();
```

`config` is silently ignored for `anthropic`, `gemini`, and `ollama` — those
providers speak a different wire protocol and their adapters never read it.
An inline `apiKey` also satisfies `.withStrictValidation()`'s missing-key
check — you don't need the provider's env var set at all when the key is
supplied this way.

Provider credentials stay isolated. If `GROQ_API_KEY` or `XAI_API_KEY` is
missing, the adapter fails rather than sending `OPENAI_API_KEY` to a different
host. Keys are read when the provider layer is built, so set the environment first.

**Known limitation:** the mechanism is wire-protocol-generic (Chat
Completions request/response shape, SSE streaming, tool-call encoding), but
it is only verified against dialect-exact mocks in this repo's test suite,
not against every real vendor. A vendor with protocol drift (nonstandard
streaming chunk shape, a `reasoning_effort`-equivalent field under a
different name, etc.) may need its own adapter. Embeddings only work if the
vendor implements an OpenAI-shaped `/embeddings` endpoint (Groq and xAI do not).

### Environment Variables

```bash
ANTHROPIC_API_KEY=sk-ant-...
OPENAI_API_KEY=sk-...
GOOGLE_API_KEY=...
GROQ_API_KEY=gsk_...
XAI_API_KEY=xai-...
OLLAMA_ENDPOINT=http://localhost:11434   # defaults to this
LITELLM_BASE_URL=http://localhost:4000   # LiteLLM proxy endpoint

TAVILY_API_KEY=tvly-...                  # web search — Tavily (primary)
BRAVE_SEARCH_API_KEY=BSA...              # web search — Brave (fallback)
SERPER_API_KEY=...                       # web search — Serper/Google (fallback)
KEENABLE_API_KEY=...                     # web search — Keenable (fallback)
```

Tuning variables (`LLM_DEFAULT_MODEL`, `LLM_DEFAULT_TEMPERATURE`, `LLM_MAX_RETRIES`, `LLM_TIMEOUT_MS`) are listed with their defaults in [Configuration: environment variables](/reference/configuration/#environment-variables).

## Web Search Providers

The built-in `web-search` tool supports five providers that are tried in priority order. The first provider that returns usable results wins; the rest are skipped. No configuration is required to use DuckDuckGo (the no-key fallback).

| Provider       | Env var                                       | API key required | Notes                                          |
| -------------- | --------------------------------------------- | :--------------: | ---------------------------------------------- |
| **Tavily**     | `TAVILY_API_KEY`                              | Yes              | High-quality results; primary recommended provider |
| **Brave**      | `BRAVE_SEARCH_API_KEY` or `BRAVE_API_KEY`     | Yes              | Full-web coverage; good Tavily fallback        |
| **Serper**     | `SERPER_API_KEY`                              | Yes              | Google-backed results; 2,500 free queries/month, low-cost plans |
| **Keenable**   | `KEENABLE_API_KEY`                            | Yes              | Tried after Serper and before DuckDuckGo       |
| **DuckDuckGo** | *(none)*                                      | No               | Instant answers only; limited coverage but always available |

### Provider chain

```
Tavily → Brave → Serper → Keenable → DuckDuckGo
```

Each provider is skipped automatically if its API key is not set. If a provider returns an error or no usable rows, the chain continues to the next one.

### Enabling Serper

Serper proxies Google Search results and is a good option when Tavily quota is exhausted or when you want low-cost, high-volume search. Sign up at [serper.dev](https://serper.dev) to get an API key.

```bash
SERPER_API_KEY=your-serper-api-key
```

<!-- docs-skip-typecheck -->
```typescript
// No code changes needed — set the env var and web-search uses Serper automatically
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withTools(["web-search"])
  .build();

// The agent will now use Tavily → Brave → Serper → Keenable → DuckDuckGo as its search chain
```

## Live Model Discovery

`listProviderModels` asks a provider which models it serves right now, and `resolveProviderModels` does the same but falls back to every model the framework knows when discovery fails or no key is set: the presets first, then each chat model the bundled price list prices for that provider. Each row says where it came from (`listedBy: "live" | "static" | "price-book"`), and an out-of-credits or spending-limit refusal fails with `ModelDiscoveryError` reason `"quota"`. Anthropic, OpenAI, Gemini, Groq, xAI, LiteLLM and Ollama are supported. Listings are cached for 10 minutes per provider, endpoint and hashed credential; failures are never cached. A key is sent only to its own provider's host, and redirects are not followed. Inactive Groq models are skipped.

OpenAI `gpt-5*` and o-series ids send `max_completion_tokens` and omit `temperature`, which those models reject.

### Models the framework does not list

A model id with no row in the built-in capability table still gets usable limits:

- **Discovery.** At build, Ollama (`/api/show`), Gemini (`models.get`), Anthropic (`GET /v1/models/{id}`) and LiteLLM (`/model/info`) are asked once per model and process for the input limit, output limit and thinking or vision support. OpenAI states no limits, so it relies on the next rule.
- **Provisional window.** An unknown model on a hosted provider (Anthropic, OpenAI, Gemini, Groq, xAI) runs on a 128,000-token window with native tool calling (Groq and xAI 131,072), marked `provisional: true` in the `capability-resolved` trace event. An unknown LiteLLM model keeps the conservative 2,048-token fallback, because a proxy often fronts a local model that truncates silently.
- **Learned limits.** When a provider rejects a request with an error that states the real limit ("maximum context length is 64000 tokens"), that limit is recorded for the model, so the next resolve uses it. The request is not retried. `learnedCapabilityLimitFor(provider, model)` lists what was learned.
- **Gemini variants.** Ids such as `gemini-flash-latest` or a dated `-preview` take the limits of the nearest listed model of the same variant (pro, flash or flash-lite).

Static table rows always win over discovered and learned values. To set a window yourself, `.withModel({ model, numCtx })`; it applies only to that agent.

## Model Presets

`ModelPresets` (exported from `@reactive-agents/llm-provider`) lists pre-configured models with a context window and a quality tier:

| Preset                  | Provider  | Model                        | Context Window | Quality |
| ----------------------- | --------- | ---------------------------- | -------------- | ------- |
| `claude-haiku`          | Anthropic | `claude-haiku-4-5`           | 200K           | 0.60    |
| `claude-sonnet`         | Anthropic | `claude-sonnet-4-6`          | 1M             | 0.85    |
| `claude-sonnet-4-5`     | Anthropic | `claude-sonnet-4-5-20250929` | 200K           | 0.90    |
| `claude-opus`           | Anthropic | `claude-opus-4-8`            | 1M             | 1.00    |
| `gpt-4o-mini`           | OpenAI    | `gpt-4o-mini`                | 128K           | 0.55    |
| `gpt-4o`                | OpenAI    | `gpt-4o`                     | 128K           | 0.80    |
| `gpt-5.4`               | OpenAI    | `gpt-5.4`                    | 1M             | 0.90    |
| `gpt-5.5`               | OpenAI    | `gpt-5.5`                    | 1M             | 1.00    |
| `gemini-2.5-flash-lite` | Gemini    | `gemini-2.5-flash-lite`      | 1M             | 0.70    |
| `gemini-2.5-pro`        | Gemini    | `gemini-2.5-pro`             | 1M             | 0.95    |

Calls are billed from the PriceBook, not from a preset: per-model rates for input, output, cache and long-context tiers, from a bundled price snapshot or your own pricing. A model with no known price reports its cost as unknown. Use `priceFor(provider, model)` to read a model's current rates. See [How calls are priced](/features/cost-tracking/#how-calls-are-priced).

Each provider's default model (used when you omit `.withModel()`): `anthropic` `claude-sonnet-4-6`, `openai` `gpt-4o`, `gemini` `gemini-3.6-flash`, `groq` `openai/gpt-oss-120b`, `xai` `grok-4.7`, `bedrock` `us.anthropic.claude-sonnet-4-6`, `litellm` `gpt-4o`, `ollama` `llama3.2`.

## Tool Calling

When tools are enabled, each provider translates tool definitions to its native format automatically:

- **Anthropic** — `tools` parameter with Anthropic's `tool_use` format; last tool marked with `cache_control` to cache the full schema block
- **OpenAI** — `tools` array with `function_calling`; automatic prompt caching applies to tool schemas
- **Gemini** — `functionDeclarations` in `tools` array; function calling supported natively
- **Groq** — OpenAI-compatible `tools` array; native function calling on LPU-hosted models
- **xAI** — OpenAI-compatible `tools` array; native function calling on Grok models
- **Ollama** — OpenAI-compatible `tools` array via the Ollama SDK
- **LiteLLM** — OpenAI-compatible `tools` array forwarded to proxy

### Forcing a tool call

`CompletionRequest.toolChoice` takes `"auto"` (default) or `"required"`. With `"required"`, the response must contain at least one call to a tool in `tools`, on both `complete()` and `stream()`. Set it on the request you pass to `LLMService`; the `tools` on that request are the only ones it can call.

Each provider maps this to its native control: Anthropic `tool_choice: { type: "any" }` (extended thinking is turned off for that call), OpenAI, Groq, xAI and LiteLLM `"required"`, Gemini `functionCallingConfig.mode: "ANY"`, and Ollama constrained decoding. On Ollama, if the output does not parse, it comes back as plain text.

### Per-request thinking

`CompletionRequest.thinking?: boolean` overrides `LLMConfig.thinking` for one call. `false` turns thinking off for that call (Ollama `think: false`, Gemini `thinkingBudget: 0`, OpenAI and LiteLLM without `reasoning_effort`). Models that always reason keep the server default. Omit the field to keep the configured setting.

### Images in messages

Image parts reach **OpenAI, LiteLLM, Ollama, Gemini and Anthropic** models. Images a tool returns (for example an MCP screenshot tool) reach the model as images too.

If a model cannot take an image, the image is replaced by a text note such as `[image omitted: image/png, 41 KB; model has no image input]`, and a `content-part-degraded` warning is logged. Nothing is dropped silently.

## Prompt Caching

Each provider implements caching differently. When the provider reports cached tokens, the framework bills them at that model's own cache-read and cache-write rates from the PriceBook. Cache rates differ per model, not per provider (for example, Anthropic cache reads are 0.1x input on Sonnet 4.6 and 0.05x on Opus 5.5). See [How calls are priced](/features/cost-tracking/#how-calls-are-priced).

### Anthropic — Explicit `cache_control`

Anthropic requests carry a top-level `cache_control: { type: "ephemeral" }` hint, caching the prefix (tools, system prompt, and prior turns) above the model's minimum cacheable threshold.

When a request carries `stableMessageCount` (leading messages identical to the previous call, set by the kernel), the adapter also marks the last stable message with an explicit cache breakpoint.

Cache TTL is 5 minutes by default. Opt in to the 1-hour cache (`ttl: "1h"`) via `.withModel({ model, cacheTtl: "1h" })`, `.withProvider("anthropic", { anthropicCacheTtl: "1h" })`, or `cacheTtl: "1h"` in agent files; 1-hour writes report `cacheCreation1hInputTokens` and bill at `cacheWrite1h` ([details](/reference/builder-api/core-and-model/#prompt-cache-options)).

**Bedrock (Claude)** sends the same top-level hint and also marks the last stable message when `stableMessageCount` is set (no `ttl` on its marker).

**Opt-in system breakpoint:** `cacheSystemPrompt: true` (Anthropic and Bedrock) caches the system block explicitly. Off by default. Set it on the builder with `.withModel({ model: "claude-sonnet-4-5", cacheSystemPrompt: true })`; the agent-file config key is `cacheSystemPrompt`. A system prompt that changes between calls pays the 1.25x write premium each time. No lift is measured.

### Gemini — Automatic Implicit Caching

Gemini 2.0 Flash and 2.5 models support **automatic context caching** — Google's servers cache repeated prefixes server-side with no client code required. When a cache hit occurs, `cachedContentTokenCount` is returned in the usage metadata and the framework bills those tokens at the model's cache-read rate.

```typescript
// No special config needed — Gemini caches automatically
const agent = await ReactiveAgents.create()
  .withProvider("gemini")
  .withModel("gemini-2.5-flash")
  .withTools({ builtins: true })
  .build();
// Repeated system prompts and tool schemas are cached by Gemini automatically
```

### OpenAI — Automatic Caching

OpenAI applies automatic prompt caching server-side for inputs longer than 1,024 tokens. Cached tokens are returned as `cached_tokens` in the usage object and the framework bills them at the model's cache-read rate (for example 0.1x input on `gpt-5.4`, 0.5x on `gpt-4o`).

Opt-in: `openaiPromptCacheKey` ([details](/reference/builder-api/core-and-model/#prompt-cache-options)).

## Provider Adapters

Provider adapters are hook objects the kernel calls at specific points to compensate for model-specific behavior, especially on local and mid-tier models. The framework ships three, selected automatically by model tier:

| Tier       | Adapter           | Behavior                                                              |
| ---------- | ----------------- | --------------------------------------------------------------------- |
| `local`    | `localModelAdapter` | Continuation/synthesis steering, error recovery, quality check |
| `mid`      | `midModelAdapter`   | Lighter continuation hint + synthesis prompt                        |
| `large` / `frontier` | `defaultAdapter` | Structured decision framework only                        |

### Adapter Hooks (5 total)

| Hook              | When it fires                                              | What it does                                           |
| ----------------- | ---------------------------------------------------------- | ------------------------------------------------------ |
| `continuationHint` | Each iteration when required tools are still pending      | Inject guidance as user message after tool results     |
| `errorRecovery`   | When a tool call returns a failed result                   | Append context-aware recovery hint to the observation  |
| `synthesisPrompt` | Research→produce transition (all search tools satisfied)   | Replace generic progress message with "write it now"   |
| `qualityCheck`    | Once before final answer (gated by `qualityCheckDone` flag)| Self-eval prompt; fires only once to prevent loops     |
| `parseToolCalls`  | Every provider `complete()` / `stream()` response          | Normalize malformed native tool calls (e.g. qwen3 stringified `arguments`) before the kernel sees them |

Access the built-in adapters directly for inspection or extension:

```typescript
import { selectAdapter } from "@reactive-agents/llm-provider";
import { localModelAdapter, midModelAdapter, defaultAdapter } from "@reactive-agents/llm-provider";
```

**Calibration composes with the tier adapter; it does not replace it.** A model with a calibration file keeps all of its tier-adapter hooks (`continuationHint`, `errorRecovery`, `synthesisPrompt`, `qualityCheck`) and also gains its calibrated profile overrides (e.g. `toolResultMaxChars`). Earlier releases dropped every tier hook when a calibration file was present.

## Model Calibration

Models differ. One takes parallel tool calls, another only one at a time. One needs tool output kept short, another uses a recall tool well. A calibration is a small per-model profile that lets the harness adapt to those differences, so a 4B local model and a frontier model can run the same agent loop.

### What a calibration changes

The harness reads these fields today:

| Field | What it changes in a run |
| --- | --- |
| `parallelCallCapability` | `"sequential-only"` or `"partial"` caps how many tool calls the blueprint strategy batches per turn (1 or 2). |
| `observationHandling` | `"uses-recall"` forces the recall tool on for that model. |
| `optimalToolResultChars` | Sets the tool-result size limit (`toolResultMaxChars`) in the model's context profile. |
| `classifierReliability` | `"low"` makes the harness distrust its required-tool classifier; the adaptive strategy skips classifier evaluation. |
| `actOrAnswer` | `"proactive"`, `"retry"` or `"off"`: whether a stalled turn is answered by forcing a tool call. An explicit harness setting wins ([Harness Control](/features/harness-control/)). |
| `toolCallDialect` | Feeds the local provider's decision on whether the model supports native tool calling. A `"none"` claim from a single run is ignored. |

`steeringCompliance` and `systemPromptAttention` are recorded in calibration files but change nothing in a run today.

### Where a calibration comes from

With calibration on (`.withCalibration("auto")`, the default when reasoning is enabled), a model resolves in tiers, each overriding the one before for the fields it declares: **shipped**, then **community**, then **learned**.

1. **Shipped** (always on): the calibration file the framework ships for the model. A model with no file gets framework defaults.
2. **Community** (opt-in): a shared profile for the model, fetched at run start.
3. **Learned** (opt-in): this machine's own recorded runs.

Both extra tiers are off by default. Turn them on explicitly:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("ollama")
  .withModel("qwen3:4b")
  .withReasoning()
  .withCalibration("auto", { learned: true, community: true })
  .build();
```

**Learned.** Every run records a small observation on disk (`~/.reactive-agents/observations`, or the directory in `REACTIVE_AGENTS_OBSERVATIONS_DIR`), whether or not this tier is on. Nothing is uploaded. With `learned: true`, once a model has 5 recorded runs (the last 50 per model are kept), what was observed replaces `parallelCallCapability` (share of runs with parallel tool turns: 80% or more is `"reliable"`, under 20% `"sequential-only"`, else `"partial"`), `classifierReliability` (`"low"` when at least 40% of runs required a tool that was never called) and `actOrAnswer`. Turn it on for models the framework ships no file for: with it, such a model resolves to the framework defaults plus what was learned; without it, it runs on generic defaults.

**Community.** With `community: true`, the framework sends one `GET https://api.reactiveagents.dev/v1/profiles/<model-id>` at run start. The model id is the only thing in the request: no prompt, output, tool or run data, and no body. Like any HTTP request it reveals your IP address to the server. The reply is cached for 24 hours in `~/.reactive-agents/community-profiles/`, so most runs send nothing; a 404, a failure or an offline machine falls back to the stale cache, then to the shipped file. `DO_NOT_TRACK=1` or `REACTIVE_AGENTS_TELEMETRY=0` blocks the request even with the option on. For a proxy or mirror set `REACTIVE_AGENTS_TELEMETRY_PROFILES_URL` (full URL) or `REACTIVE_AGENTS_TELEMETRY_BASE_URL`. This is separate from the opt-in run reports on the [Telemetry](/telemetry/) page.

### Modes

`.withCalibration(mode, options?)` takes:

- `"auto"`: resolve tiers as above. `options` is `{ learned?: boolean; community?: boolean }`, both default `false`.
- `"skip"`: no calibration lookup, pure tier-based adapters. Honored even when reasoning is enabled.
- A `ModelCalibration` object: used as given, for example one produced by the calibration probe suite. `options` are ignored.

There is no `"off"` mode.

`resolveModelCalibrationWithProvenance(modelId)` returns the calibration and the source of each field (`"shipped"`, `"community"`, `"learned"` or `"default"`). Called directly it applies local observations by default; an agent run only does so when `learned` is on.

```typescript
import { resolveModelCalibrationWithProvenance } from "@reactive-agents/runtime";

const res = resolveModelCalibrationWithProvenance("qwen3:4b");
res?.calibration.parallelCallCapability; // "partial"
res?.provenance.parallelCallCapability;  // "learned"
```

A learned value equal to the earlier tier's value keeps the earlier tier's label.

## Embeddings

Embeddings are routed through the configured embedding provider regardless of which chat provider you use:

```bash
EMBEDDING_PROVIDER=openai
EMBEDDING_MODEL=text-embedding-3-small
EMBEDDING_DIMENSIONS=1536
```

```typescript
const vectors = await llm.embed(["text to embed", "another text"]);
// Returns: number[][] (one vector per input text)
```

## Structured Output

Parse LLM responses into typed objects with automatic retry on parse failure:

```typescript
import { Schema } from "effect";

const WeatherSchema = Schema.Struct({
  city: Schema.String,
  temperature: Schema.Number,
  conditions: Schema.String,
});

const weather = await llm.completeStructured({
  messages: [{ role: "user", content: "Weather in Tokyo" }],
  outputSchema: WeatherSchema,
  maxParseRetries: 2,
});
```

How each provider holds the model to the schema:

| Provider | Schema enforcement |
| --- | --- |
| **Anthropic** | Forced tool call: one tool whose `input_schema` is your schema, with `tool_choice: { type: "tool" }`. The tool input is the result. A non-object schema (an array, a union) travels as a `value` property and is unwrapped. When extended thinking is on for the call, Anthropic does not allow a forced tool, so the call uses a schema prompt with a `{` prefill instead |
| **OpenAI** | Native structured outputs (`response_format: json_schema`) |
| **Ollama** | `format` set to your JSON Schema |
| **Gemini** | JSON mode (`responseMimeType: "application/json"`) with `responseSchema` |
| **LiteLLM** | Schema prompt only |

Every path decodes the result against your schema. If decoding fails, the error is sent back to the model and it tries again, up to `maxParseRetries`. When every attempt fails, the call fails with `LLMParseError`.

### Thinking chunks in streams

For models that reason before answering, `stream()` emits `thinking_delta` events (each with a `thinking` string) before the `text_delta` events. Thinking is emitted only when it is on for that model and call. A model that always reasons still produces them.

## Typed provider errors

Provider failures are tagged errors you can match on with `Effect.catchTag`:

| Tag | Fields | When |
| --- | --- | --- |
| `LLMError` | `message`, `provider`, `cause?` plus classification fields | Generic failure, classified (retryable or not) |
| `LLMRateLimitError` | `message`, `provider`, `retryAfterMs` | 429 with a retry hint |
| `LLMContextOverflowError` | `message`, `tokenCount`, `maxTokens` (0 if unstated), `errorClass?` | Prompt over the window (`context_overflow`) or request too large (`request_too_large`) |
| `LLMMalformedOutputError` | `message`, `provider`, `status?`; `errorClass: "malformed_output"`, `retryable: true` | The provider rejected the model's own output (e.g. Ollama "XML syntax error … unexpected EOF", Groq `tool_use_failed`). The request was fine; a resample can succeed |
| `LLMProviderFallbackExhaustedError` | `message`, `provider`, `attempts`, `quotaExhausted`, `quotaExhaustedProviders`, `lastError` | Every entry in a fallback chain failed; `quotaExhausted` is `true` when all depleted quota |

Classification drives retry and failover: rate limits and transient errors retry with backoff, overflow compacts context, and malformed output resamples. Quota exhaustion (`errorClass: "quota"`) never retries the same account, and triggers failover in a fallback chain (`withProviderFallback` / `.withFallbacks([...])` — see [Provider Fallbacks](/cookbook/error-handling/#provider-fallbacks)).

When a reasoning run hits a recoverable failure mid-stream, the kernel recovers by class up to `withHarness({ llmRecoveryBudget })` attempts (default 2, never the same class three times in a row), emitting an `llm-recovery` signal.

## Automatic Retry and Timeout

All providers include built-in retry logic with exponential backoff:

- **Rate limit (429)** — Retried with backoff, tracked as `LLMRateLimitError`
- **Timeout** — Configurable per-request, defaults to 30 seconds
- **Retries** — Configurable, defaults to 3 attempts

## Testing

Use `withTestScenario()` for deterministic, offline testing:

```typescript
const agent = await ReactiveAgents.create()
  .withTestScenario([
    { match: "capital of France", text: "Paris is the capital of France." },
  ])
  .build();
```

## What's Next

- [Local Models](/guides/local-models/) — running the Ollama provider well on small models
- [Cost Tracking](/features/cost-tracking/) — model routing and budget enforcement across providers
- [Testing Agents](/cookbook/testing-agents/) — the deterministic test provider shown above, in depth
