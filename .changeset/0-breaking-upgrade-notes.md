---
"reactive-agents": minor
"@reactive-agents/llm-provider": minor
"@reactive-agents/observability": minor
"@reactive-agents/tools": minor
---

**BREAKING: read these upgrade notes before moving from v0.21.0.**

### 1. Slim install: provider SDKs and OpenTelemetry are now optional peer dependencies (#310)

`ollama`, `@anthropic-ai/sdk`, `openai`, `@google/genai` and the six `@opentelemetry/*` packages (`api`, `resources`, `sdk-trace-base`, `sdk-metrics`, `exporter-trace-otlp-http`, `exporter-metrics-otlp-http`) are no longer installed with `reactive-agents`. `@reactive-agents/observe` (needed for `.withOpenInference()`) is an optional peer too. This includes `ollama`, the local default: a fresh install no longer contains it.

| You use | Install |
| --- | --- |
| `.withProvider("ollama")` (local default) | `ollama` |
| `.withProvider("anthropic")` | `@anthropic-ai/sdk` |
| `.withProvider("openai")` | `openai` |
| `.withProvider("gemini")` | `@google/genai` |
| `.withProvider("bedrock")`, `"litellm"`, `"test"` | nothing |
| `.withProvider("ai-sdk")` | `@ai-sdk/provider` (already an optional peer in v0.21.0; only the range widened, now `^2.0.0 \|\| ^3.0.0`) |
| OTLP export (`ObservabilityServiceLive({ otlp })`) | the six `@opentelemetry/*` packages above |
| `.withOpenInference()` | `@reactive-agents/observe` |

If you forget one, the run fails at the first model call, not at `.build()`, with a non-retryable error that names the package, for example `Install @anthropic-ai/sdk to use the "anthropic" provider`. Without OpenTelemetry the tracer falls back to built-in local W3C span tracing. Measured default install (clean `npm install`, 2026-12-17): about 93 MB on disk instead of 212 MB for published v0.21.0 (see `slim-default-install.md`).

### 2. MCP SDK v2 (#347)

`@modelcontextprotocol/sdk` `^1.32.2` is replaced by `@modelcontextprotocol/client` and `@modelcontextprotocol/server` `~2.4.0` in `@reactive-agents/tools`, `@reactive-agents/mcp-server`, `@reactive-agents/runtime` and `@reactive-agents/docs-mcp`. If you import MCP SDK types through our packages, re-check them. The server still serves stateless `2025-*` clients unless you pass `legacy: "reject"`. The client falls back to the legacy `initialize` handshake when `server/discover` is unavailable.

### 3. Behaviour change: approval and hook failures fail closed (#332)

A tool batch where any gated call is denied now runs none of its tools. A `.withHook()` hook that throws, rejects or times out blocks execution unless you set `onFailure: "ignore"`.
