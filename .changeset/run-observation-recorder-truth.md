---
"@reactive-agents/runtime": patch
---

The run observation (local calibration learning, `~/.reactive-agents/observations`) and the opt-in community `RunReport` now record what the run did:

- `dialect` / `toolCallDialectObserved` is the tool-call dialect the kernel resolved (`native-fc`, `fenced-json`, `pseudo-code`, `nameless-shape`). It was dropped at the reasoning-result boundary, so every run recorded `"none"`.
- `parallelTurnCount` counts model replies that carried two or more tool calls. Calls are grouped by the model reply that requested them (its LLM call id, else the kernel pass and iteration). Before, the calls of one batched reply were split across reasoning steps, so batching models recorded almost no parallel iterations and learned calibration would have rated them sequential-only.
