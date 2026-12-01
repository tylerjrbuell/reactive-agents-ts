---
"@reactive-agents/core": minor
---

`LLMExchangeEmitted` can now carry per-call context attribution: `callId`, `contextWindow`, `toolSchemas` and `context`. `ToolCallStarted`, `ToolCallCompleted` and `SignalRenderedEmitted` gain an `llmCallId` that links them to the exchange. All fields are optional, so existing producers compile unchanged.

The shapes are exported from `@reactive-agents/core` as one definition: `ContextAttribution`, `ContextSectionSize`, `ContextSectionKind`, `ContextItemChange`, `ContextItemChangeKind`, `ToolSchemaManifest`, `ToolSchemaWireSize`, `ContextWindowSize` and `TokenCountSource`.
