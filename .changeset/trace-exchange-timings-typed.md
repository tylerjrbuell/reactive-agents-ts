---
"@reactive-agents/trace": patch
---

The `llm-exchange` trace event now declares `response.timings` (core's `ProviderTimingsReport`: optional `loadMs`, `prefillMs`, `decodeMs`, `totalMs`). Recorded traces already carried this provider-measured load / prefill / decode split; trace readers and `rax-diagnose` can now read it typed. Additive: traces without it load unchanged.
