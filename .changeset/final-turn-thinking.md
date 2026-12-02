---
"@reactive-agents/reasoning": minor
---

New harness switch `finalTurnThinking: "adaptive" | "off"` (`RA_FINAL_TURN_THINKING=adaptive`). The default is `"off"`, so nothing changes unless you set it.

With `"adaptive"`, the final iteration of a run on a thinking-capable Ollama model is requested with thinking off. It applies only when the iteration is answer-only by the lean final turn's rule: the declared tool work is done and every named input was read. Unlike `leanFinalTurn`, the tools and the output budget stay the same. Only thinking changes, and only for that one call.

It applies at most once per tool call. Models without a thinking mode and other providers are never affected. Each activation emits a `guard-fired` event (`guard: "final_turn_thinking"`, outcome `redirect`).
