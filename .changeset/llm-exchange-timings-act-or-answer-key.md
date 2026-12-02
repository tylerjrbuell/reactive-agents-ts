---
"@reactive-agents/reasoning": patch
---

Traces now record two facts they used to drop. Nothing the model sees changes.

- Each `llm-exchange` trace record carries the provider's `response.timings` (`ProviderTimings`: `loadMs`, `prefillMs`, `decodeMs`, `totalMs`) when the provider reports them, for both `stream()` and `complete()` calls. Ollama reports them. Providers that report no durations leave the field absent.
- Every act-or-answer activation now leaves a trace activity key. When the forced iteration returns no tool call, or its forced request fails, the `guard-fired` event carries `metadata.cause: "no-call"`. `mechanismActivity` then reports `guard:act-or-answer:pass@no-call`. Before this change, these activations left no key, so activation counts were too low. Activations that call a tool or answer keep `guard:act-or-answer:redirect`.
