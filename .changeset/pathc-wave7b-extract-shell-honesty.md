---
"@reactive-agents/reasoning": patch
"@reactive-agents/llm-provider": patch
"@reactive-agents/tools": patch
"@reactive-agents/ui-core": patch
"@reactive-agents/cortex": patch
---

Path C Wave 7b:
- Retire default-on synchronous LLM `extractObservationFacts` across all tiers (opt-in only via `observationSummary: true`), keeping oversized tool outputs on the zero-token deterministic compressed preview + spill-to-store path.
- Enforce `think: false` and strict `num_predict === maxTokens` (no thinking-headroom widening) on Ollama utility `complete()` calls (`purpose` in `extract` / `classify` / `verify`, or `thinking: false`), while preserving main reasoning turn thinking and headroom.
- Mark genuine non-zero `shell-execute` exits (`exitCode >= 2`, or `exitCode === 1` with non-empty `stderr` and empty `stdout`, or timed out) as `success: false` / `ok: false` while keeping exit `0` and benign exit `1` with empty `stderr` (`grep` / `diff` no-match) as `ok: true`, and propagate `success: false` through kernel observations, `RunLedger`, `okToolCalls`, and conversation assembly.
- Preserve `[stderr]` and `[exit code N]` clipping on failed shell calls in `ui-core` (`finishTurnTrace`) and render `shell-exit-badge`, `stdout`, and collapsible `stderr` apart on failed shell tool cards in Cortex UI.
