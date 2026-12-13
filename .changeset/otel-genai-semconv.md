---
"@reactive-agents/observe": minor
---

Emit OpenTelemetry GenAI semantic convention attributes (`gen_ai.*`) alongside OpenInference attributes in `@reactive-agents/observe` (#312):

- **Explicitly version-pinned projection**: exports `GEN_AI_SEMCONV_VERSION` (`"1.40.0"`), `GEN_AI_SEMCONV_SCHEMA_URL` (`"https://opentelemetry.io/schemas/1.40.0"`), `GEN_AI_ATTRS`, `GEN_AI_OPERATIONS`, and `normalizeGenAiProviderName`, and stamps `schemaUrl` on the tracer's instrumentation scope when `gen_ai.*` emission is enabled.
- **Core attribute coverage**: emits `gen_ai.operation.name` (`chat`, `execute_tool`, `invoke_agent`), `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.request.max_tokens`, `gen_ai.response.finish_reasons`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_creation.input_tokens`, `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.agent.name`, and `gen_ai.agent.id`.
- **Convention toggle**: `OpenInferenceTracerLayer` emits both conventions by default; new `createOpenInferenceTracerLayer({ openInference?, genAi? })` (validated with `TracerConventionOptionsSchema`) and the optional `options` argument on `handleTracerEvent` allow opting out of either convention.
