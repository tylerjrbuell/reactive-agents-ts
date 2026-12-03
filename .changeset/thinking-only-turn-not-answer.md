---
"@reactive-agents/reasoning": patch
---

A model reply that holds only reasoning is no longer shipped as the answer. When a model call returned empty content with provider-separated thinking (for example Ollama thinking models at `end_turn`, no tool call), the kernel took the thinking as the model's thought, and after two exit-gate denials it became `result.output` and the `FinalAnswerProduced` answer of a succeeded run. The thinking now stays evidence only (`metadata.thinking` on the thought step). A `FINAL ANSWER:` or `ACTION:` label inside the thinking is still rescued. A thinking-only reply gets the same bounded recovery as a thinking runaway at `max_tokens`: one retry with thinking off and a short recovery turn, then the run fails with a `thinking-only reply` error instead of succeeding. Unlabelled thinking prose is rescued only when the provider reports the reply was cut off.
