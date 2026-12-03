---
"@reactive-agents/reasoning": minor
---

Final-turn thinking and input prefetch are now on by default. Final-turn thinking (`harness.finalTurnThinking`, now `"adaptive"` by default): on a thinking-capable Ollama model, the last model call of a run, which only writes the answer once the tool work is done, is sent with thinking off; its tools and output budget stay. Input prefetch (`harness.inputPrefetch`, now `true` by default): before the first model call, the harness reads the input files the task names through the normal tool path, so the model starts with their contents. Both stand down when their conditions do not hold, and those runs are unchanged.

The 2026-12-02 adaptive A/B on four local models found no model lost solved tasks. Final-turn thinking cut model time per solved task by 32 to 66% on the thinking models. Input prefetch cut model calls per solved task by 30 to 45%.

To turn either off: set `.withHarness({ finalTurnThinking: "off" })` or `RA_FINAL_TURN_THINKING=off`, and `.withHarness({ inputPrefetch: false })` or `RA_INPUT_PREFETCH=0`. Explicit config wins over the environment. Act-or-answer `"adaptive"` and `recallFromStart` stay off by default.
