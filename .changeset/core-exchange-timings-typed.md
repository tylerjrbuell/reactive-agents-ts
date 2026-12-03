---
"@reactive-agents/core": patch
---

`LLMExchangeEmitted.response` now declares the optional `timings` field (new exported type `ProviderTimingsReport`: `loadMs`, `prefillMs`, `decodeMs`, `totalMs`, each optional). The kernel already emits this provider-measured load / prefill / decode split; EventBus subscribers can now read it typed instead of untyped. Additive: existing producers and subscribers compile unchanged.
