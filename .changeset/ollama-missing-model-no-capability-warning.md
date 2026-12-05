---
"@reactive-agents/llm-provider": patch
---

Missing Ollama models no longer print capability advice first. When Ollama reports that a model is not pulled, the capability fallback warning stays silent, so the only message is the remedy `Run: ollama pull <model>`. For a model that exists but has no built-in capability data, the warning now names what you can do (pass `{ numCtx }` on `.withModel()`). It no longer tells you to edit `STATIC_CAPABILITIES` in the framework source. That contributor hint appears only with `REACTIVE_AGENTS_DEBUG=1`.
