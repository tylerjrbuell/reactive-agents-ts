---
"@reactive-agents/llm-provider": patch
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

Zero-inheritance MCP scoping & idle-turn LRU eviction, compact `duplicate_guard` redirect, local small-model two-phase `num_predict` & demand-driven `num_ctx` budget, and continued-child scratchpad rehydration:

- **Zero-inheritance sub-agent MCP scoping & session MCP idle-turn LRU**: Prevent sub-agents from auto-inheriting parent-hydrated MCP servers onto Turn 0 unless explicitly requested in `tools`; strictly enforce `childAllowed` during proxy registration and `tool-surface-resolved`; evict idle hydrated MCP servers on multi-turn sessions (keeping only task-referenced or last-3-turn servers active on Turn 0).
- **Compact `duplicate_guard` redirect**: Cap `duplicate_guard` cached-result replay payloads to `<= 300` chars with a compact step & `recall` ref pointer for larger prior results.
- **Local small-model budget & `done_reason: "length"` recovery**: Add two-phase `num_predict` (`1536` intermediate tool-calling / `4096` final synthesis) and coarse demand-driven `num_ctx` buckets (`8192` / `16384` / `32768`, honoring explicit `numCtx` / `numCtxPolicy: "fixed"` overrides) on Ollama local-tier thinking models; map empty `done_reason: "length"` outputs cleanly to `stopReason: "max_tokens"` across `complete()` and `stream()`.
- **Continued-child scratchpad rehydration, `recall` deferred-tool hint & `completeStructured` model fidelity**: Snapshot and rehydrate child `currentScratchpadStore` refs across `manage-agents(action: "continue")`; add a 1-line `discover-tools` hint when `recall` misses on a known/deferred tool name; thread resolved model id into `completeStructured` `llm-exchange` trace events.
