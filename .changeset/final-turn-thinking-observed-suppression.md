---
"@reactive-agents/reasoning": patch
---

Final-turn thinking (`finalTurnThinking: "adaptive"`) now stops asking for thinking off once the provider reports that a thinking-off request did not work. The signal is the stream usage event's `resolvedParams.thinkingSuppressed === false`, which means the model reasoned anyway. On such a model the switch saves nothing, yet it still changes the request. From that point the run's later answer-only iterations keep their normal request. Each one leaves a `guard-fired` record with outcome `pass` and `metadata.cause: "not-suppressed"` (activity key `guard:final_turn_thinking:pass@not-suppressed`). The decision reads only this observed field and never a model id. When the field is absent or `true`, behavior is unchanged.
