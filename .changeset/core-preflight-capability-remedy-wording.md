---
"@reactive-agents/core": patch
---

The capability-source build warning now gives a remedy you can act on. When no capability data exists for a model, the warning says to check that the model is pulled (Ollama) or served by the provider, and to pass `{ numCtx }` on `.withModel()` to set the context window yourself. It no longer tells you to edit `STATIC_CAPABILITIES` in the framework source; that contributor hint appears only with `REACTIVE_AGENTS_DEBUG=1` (or `true`). `capabilitySourcePreflight` takes an optional second argument `{ debug }` to choose the wording explicitly.
