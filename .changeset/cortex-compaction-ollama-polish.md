---
"@reactive-agents/llm-provider": patch
"@reactive-agents/cortex": patch
---

- Classify Ollama malformed tool-call argument JSON and repair failures (including `gemma4:e4b` `invalid arguments in call to tool` / `repair failed to produce valid JSON arguments`) as `malformed_output` (`LLMMalformedOutputError`, retryable resample) and unwrap string-valued Ollama JSON error bodies in `oneLineReason`.
- Replace Cortex's transient compaction card with a persistent inline hairline separator showing before/after token savings (`Context compacted · 210.7k → 16.8k tokens`) positioned between pre- and post-compaction content across both in-turn and manual `/compact` flows, persisted across session reloads.
- Polish Cortex error handling and context controls: sanitize and make `ChatErrorBanner` dismissible with clean rerun fallback, add actionable local-model/Ollama error guidance in `ChatRunFailedNote`, and add a one-click Compact button in `ChatContextMeter` when context is filling up.
