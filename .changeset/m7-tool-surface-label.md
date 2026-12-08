---
"@reactive-agents/reasoning": patch
---

The `tool-surface-resolved` trace now matches the native tool list the model receives. On native function calling the harness strips harness-scope tools (final-answer, discover-tools, recall) from the wire; the trace used to list them as visible with reason `meta-floor`. They are now left out of `visible` and `callable` and carry a `hidden:` reason. The strip and the label share one predicate (`isHarnessScopedTool`). The tools the model sees do not change.
