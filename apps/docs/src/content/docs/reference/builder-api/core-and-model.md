---
title: Core, model and profiles
type: reference
description: >-
  Builder reference for identity, prompts, model and provider selection, HarnessProfile presets and harness-level toggles.
sidebar:
  order: 2
topic: config-reference
related:
  - reference/builder-api
  - reference/configuration
  - guides/choosing-a-stack
---

Methods that decide who the agent is and which model runs it: identity and prompts, model and provider, and the profile and harness toggles that set the baseline capability set. Part of the [builder reference](/reference/builder-api/).

## Identity & prompts

| Method             | Signature                                   | Description                                                                                             |
| ------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `withName`         | `(name: string) => this`                    | Display name / `agentId` basis                                                                          |
| `withAgentId`      | `(id: string) => this`                      | Pin a **stable** `agentId` instead of the generated `${name}-${Date.now()}`. All memory and run data keyed on `agentId` accumulates across builds that share the ID (e.g. a UUID or Cortex session ID) |
| `withPersona`      | `(persona: AgentPersona) => this`           | Structured steering: `{ name?, role?, background?, instructions?, tone?, traits?, responseStyle? }`. `traits` is a string array; `responseStyle` is `"prose"`, `"bullet-points"` or `"structured"`. A bad value throws `PersonaOptionError` |
| `withSystemPrompt` | `(prompt: string) => this`                  | Custom system prompt; if persona is set, persona text is prepended                                      |
| `withEnvironment`  | `(context: Record<string, string>) => this` | Extra key/value context merged into the system prompt's `Environment:` block (framework already injects date/time/tz/platform). A field named exactly `Date`, `Time`, `Timezone` or `Platform` (case-sensitive) replaces that built-in line's value instead of adding a second line, so `{ Date: "Monday, December 1, 2026" }` lets a replayed or forked run show the recorded date. A `Time` field lists at the end when the time line is off (the default date precision) |

## Model & Provider

| Method         | Signature                                                                                    | Description                                                                |
| -------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `withModel`    | `(model: string, params?: Omit<ModelParams, "model">) => this`                               | Set the LLM model by name (e.g., `"claude-sonnet-4-6"`), optionally with `thinking`, `temperature`, `maxTokens`, `numCtx` |
| `withModel`    | `(params: ModelParams) => this`                                                              | Set model with advanced parameters: `thinking`, `temperature`, `maxTokens`, `numCtx`. `model` may be omitted to keep the provider default |
| `withThinking` | `(options?: boolean \| ThinkingOptions) => this`                                             | Enable native thinking / reasoning mode with optional effort + budget. The rich-config home for thinking; `.withModel({ thinking })` remains the quick boolean. `true` / absent enables, `false` disables, or pass `{ effort, budgetTokens }`. Off unless enabled. |
| `withProvider` | `(provider: "anthropic" \| "openai" \| "ollama" \| "gemini" \| "groq" \| "xai" \| "litellm" \| "test", options?: WithProviderOptions) => this` | Set the LLM provider. Options: `baseUrl`, `apiKey`, `headers`, `useStoredKey`. See [Provider keys](#provider-keys) |

### Provider keys

By default the provider reads its key from its environment variable (for example `ANTHROPIC_API_KEY`), or from `apiKey` when you pass one. To use a key saved with [`rax keys set`](/reference/cli/keys/) or in [Cortex Settings](/features/cortex/settings-and-keys/), opt in with `useStoredKey`:

```typescript
// Uses the key saved with `rax keys set anthropic` when ANTHROPIC_API_KEY is unset.
const agent = await ReactiveAgents.create()
    .withProvider("anthropic", { useStoredKey: true })
    .build()
```

- **Off by default.** Without `useStoredKey: true` the builder never reads the per-user key store (`~/.reactive-agents/keys`).
- **Precedence:** an explicit `apiKey`, then the provider's environment variable, then the stored key.
- **Read once,** when `.withProvider()` runs. A key saved later does not reach an agent built from that builder.
- The key is never logged and never appears in `toConfig()` output. A store that cannot be read prints one builder notice naming the reason, and the agent continues without the stored key. A provider with no stored key (for example `test`) ignores the option with a notice.
- A stored Ollama key is sent only to an https, non-loopback endpoint.

`reactive-agents` (and `@reactive-agents/runtime`) exports the options type as `WithProviderOptions`.

### ModelParams

```typescript
interface ModelParams {
    model: string // Model identifier (provider-specific)
    thinking?: boolean // Enable thinking/reasoning mode (auto-detected if omitted)
    temperature?: number // Sampling temperature 0.0–1.0
    maxTokens?: number // Maximum output tokens
    numCtx?: number // Exact provider context window (Ollama num_ctx); ignored by providers without a context knob
}
```

<!-- docs-skip-typecheck -->
```typescript
// String form — simple model selection
.withModel("claude-opus-4-8")

// ModelParams form — local model with thinking mode
.withModel({ model: "qwen3:14b", thinking: true, temperature: 0.7 })

// ModelParams form — cap token budget
.withModel({ model: "gpt-4o", maxTokens: 2048 })

// ModelParams form — pin the exact context window sent to the provider
.withModel({ model: "qwen3:14b", numCtx: 32768 })

// (model, params) form — same as the line above
.withModel("qwen3:14b", { numCtx: 32768 })
```

Both forms accept only the `ModelParams` keys listed above. A key outside that
list (for example `provider`, which belongs in `.withProvider()`), a
wrongly-shaped argument, or a second argument after a params object throws
`ModelOptionError` (exported from `reactive-agents`) when the builder method is
called, so a typo fails at the call site instead of being silently dropped.

`numCtx` overrides the assumed/maximum context length with the exact window the
provider receives. Honored by providers that expose a context-window knob
(Ollama maps it to `num_ctx`); cloud providers that don't expose one ignore it.
It is also a first-class [`AgentConfig`](/reference/configuration/) field, so it
round-trips through `toConfig()` / `fromJSON()` and the config-driven path.

### ThinkingOptions

`.withThinking()` is the rich-config home for native reasoning mode across all
providers. `.withModel({ thinking: true })` remains the quick boolean shortcut.
Thinking stays **off unless explicitly enabled** — `undefined` never
auto-enables.

```typescript
interface ThinkingOptions {
    enabled?: boolean // Tri-state mirror of the thinking flag
    effort?: "low" | "medium" | "high" // OpenAI reasoning_effort; advisory for other providers
    budgetTokens?: number // Explicit thinking budget in tokens (still clamped)
}
```

<!-- docs-skip-typecheck -->
```typescript
// Boolean form — enable / disable
.withThinking()            // enable
.withThinking(false)       // disable

// Rich form — effort + budget
.withThinking({ effort: "high", budgetTokens: 4096 })
```

## Profiles, harness and prompts

| Method                               | Description                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `withProfile(profile)`               | Apply a `HarnessProfile` preset (`lean()` / `balanced()` / `intelligent()`) — the canonical one-line capability composition. Later `.withX()` calls override the preset.                                                                                                                                                                                                                                       |
| `withHarness(fn)`                    | Alias for `.compose(fn)` — attach a harness transform over tagged chokepoints. See [Compose API](/reference/compose-api/).                                                                                                                                                                                                                                                                                    |
| `withHarness(config)`                | Per-agent harness mechanism switches (`HarnessConfig`, a plain object; repeated calls merge). Fields and defaults: [Harness control](/features/harness-control/#fields). `disabledGuards: ["repetition_guard"]` switches off named act-time tool-call guards by id (`GUARD_IDS` from `@reactive-agents/reasoning`); it is for measurement and ablation, not production, and every guard stays on by default. Unknown ids are ignored and recorded as `ignoredGuardIds` on `run-started.config`. See [Disabling a guard](/features/harness-control/#disabling-a-guard-for-measurement). |
| `withLeanHarness()`                  | Disable the default harness capabilities. **Superseded by `HarnessProfile.lean()`**, which additionally disables reactive intelligence (this method does not). Still functional.                                                                                                                                                                                                                              |
| `withCalibration(mode, options?)`    | Per-model calibration. `mode`: `"auto"` (shipped calibration for the model id), `"skip"` (no lookup; honored even when reasoning is on) or a `ModelCalibration` object (used as given; `options` ignored). `options`: `{ learned?: boolean; community?: boolean }`, both default `false` (opt-in tiers: local run observations, and a community profile fetch). When unset, `"auto"` applies if reasoning is on and both tiers stay off. There is no `"off"` mode. See [Model Calibration](/features/llm-providers/#model-calibration). |
| `withAdaptiveHarness()`              | **Opt-in and experimental.** Mode toggle (no arguments). A policy compiler derives the run's harness (strategy, budget class, guard/horizon profile, tool surface, memory posture) at run-start from the model's capability tier + calibration, the compiled contract's horizon, and the task classification; the plan supplies DEFAULTS while any explicit `.withX()` you set OVERRIDES the corresponding field. Mid-run it recompiles on live progress evidence — deepening scaffolding when the run struggles, leaning when it flows. **Under active validation:** the cross-tier ablation (runs with and without it on several model tiers) was inconclusive (n=1 dev-hardware noise), so it is **not default-on** and sits under the project lift-gate veto. Zero cost when not called. |
| `withPrompts(options?)`              | `{ templates?: PromptTemplate[] }`                                                                                                                                                                                                                                                                                                                                                                           |
