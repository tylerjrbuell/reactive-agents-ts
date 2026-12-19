---
"@reactive-agents/reasoning": patch
"@reactive-agents/trace": patch
"@reactive-agents/runtime": patch
---

Root-cause fixes for three trace-audit follow-ups:

- **Empty-arg tool rejections (`@reactive-agents/reasoning`)**: preserve `errorRecovery` and `loopDetected` guidance under plan posture, include concrete JSON call examples (with non-empty array placeholders and enum hints) in empty-arg tool refusals, and escalate corrective guidance across repeated consecutive empty-arg turns.
- **False-positive listed-entity warnings (`@reactive-agents/reasoning`)**: skip `output-not-fabricated-listed-entities` when no tool evidence corpus was collected (zero-tool chat follow-ups) and refine `detectFabricatedListedEntities` structurally so prose sentences, inline-code spans, numeric/stat bullets, sentence-case headings, and metric labels grounded by distinctive tokens no longer trigger false advisory warnings.
- **Orphaned/incomplete trace files (`@reactive-agents/trace`, `@reactive-agents/runtime`)**: stop `TraceBridgeLayer` from writing standalone orphan JSONL files for session-level `EnvironmentChanged` events and synthetic non-run IDs (`structured-output`, `llm-direct`, `classify-tool-relevance`), and propagate `ReadableStream.cancel()` to `iterator.return()` in `AgentStream.toSSE` and `AgentStream.toReadableStream` so disconnected streams terminate cleanly with `AgentAborted`.
