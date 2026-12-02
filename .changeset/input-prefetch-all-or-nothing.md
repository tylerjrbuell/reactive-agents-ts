---
"@reactive-agents/reasoning": patch
---

Input prefetch (`harness.inputPrefetch`) is now all or nothing. When the task names several input files and any one of them cannot be read (it does not exist, is outside the file roots, is a credential path, is over the size budget or file cap, needs approval, or a guard refuses it), the harness reads none of them and the model starts from the same thread it would have without prefetch. A partial read misled models: shown two of six inputs, a model wrote all six outputs without reading the other four. The trace records one `guard-fired` event with outcome `pass` and `metadata.cause: "partial"` (activity key `guard:input-prefetch:pass@partial`) listing the skipped inputs.
