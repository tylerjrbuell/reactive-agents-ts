---
"@reactive-agents/runtime": patch
---

`createAgent({ reasoning: { maxIterations } })` now works, matching the builder's `.withReasoning({ maxIterations })`. Before, the config form was a type error and the exact decode rejected the key. The field round-trips through `agentConfigToBuilder`, `agentConfigToSource` and `toConfig()`. When a config sets both `reasoning.maxIterations` and `execution.maxIterations`, `execution.maxIterations` wins.
