---
"@reactive-agents/llm-provider": minor
"@reactive-agents/observability": minor
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

Slim the default install footprint by moving heavy LLM provider SDKs and OpenTelemetry packages to optional peer dependencies (#310):

- **`@reactive-agents/llm-provider`**: `@anthropic-ai/sdk`, `openai`, `@google/genai`, and `ollama` are now optional `peerDependencies` (`peerDependenciesMeta` with `optional: true`) instead of `optionalDependencies` (which npm/Bun installed by default). Providers dynamically import their SDK on first use and fail with a clear, non-retryable `LLMError` naming the package and install command (e.g., `Install @google/genai to use the "gemini" provider`) when absent. Built-in `bedrock`, `litellm`, and `test` providers require no extra SDK.
- **`@reactive-agents/observability`**: all six `@opentelemetry/*` packages are now optional `peerDependencies`. `makeTracer` lazily detects `@opentelemetry/api` and runs with built-in local W3C span tracing when absent; `setupOTLPExporterEffect` / `ObservabilityServiceLive({ otlp })` lazily loads OTel exporters and fails with an actionable `ExporterError` when OTel peers are not installed.
- **`@reactive-agents/runtime` & `reactive-agents`**: `@reactive-agents/observe` is now an optional `peerDependency`. `.withOpenInference()` dynamically imports `@reactive-agents/observe` and fails with an actionable `ExecutionError` naming the install command when absent.
- **Measured fresh `npm install` delta** (via `bun scripts/check-slim-install.ts --measure`):
  - `reactive-agents`: 212 MB → 94 MB on disk (154.0 MB → 72.5 MB logical, 229 → 154 packages; −55.7% disk)
  - `@reactive-agents/runtime`: 210 MB → 92 MB on disk (152.3 MB → 70.8 MB logical, 211 → 136 packages; −56.2% disk)
  - `@reactive-agents/runtime` + `@anthropic-ai/sdk`: 99 MB on disk (75.7 MB logical, 158 packages)
