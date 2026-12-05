---
"@reactive-agents/llm-provider": patch
---

`LLMTraceContext` gains optional `toolIndex` and `toolSurfaceChange` (observability only), so the kernel can carry them from the think call into the `LLMExchangeEmitted` event. Providers ignore them. Additive.
