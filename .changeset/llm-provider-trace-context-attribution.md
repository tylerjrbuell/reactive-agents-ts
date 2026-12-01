---
"@reactive-agents/llm-provider": minor
---

`CompletionRequest.traceContext` now accepts the per-call context attribution fields from `@reactive-agents/core`: `callId`, `contextWindow`, `toolSchemas` and `context`. Its shape is exported as `LLMTraceContext`. All fields are optional, so existing callers compile unchanged, and providers still never read or send `traceContext`.
