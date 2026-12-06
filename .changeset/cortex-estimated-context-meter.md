---
"@reactive-agents/ui-core": minor
"@reactive-agents/cortex": patch
---

Context readings on a guessed window render as unconfirmed, never as a measurement.

`@reactive-agents/ui-core`: `ContextPressure` gains `windowSource` (new exported `ContextWindowSource`, the wire mirror of core `ContextWindowSize["source"]`, including `"estimated"`), and `ContextWindowReading.source` accepts `"estimated"`. New `pressureWindowOf(event)` returns the window a pressure reading stands on, marked `estimated` for the framework's fallback guess, and `undefined` when the prompt already outgrew that guess. `TurnContext` gains `windowEstimated` and the turn summary line reads `context 12k / ~128k` for a guess. `contextWindowOf` and `recordedWindowOf` skip guessed windows, so context attribution, its timeline and its pressure finding never rest on a guess (the attribution shows tokens alone). `ContextAttribution.windowSource` is unchanged.

`@reactive-agents/cortex`: the chat context meter shows a reading on a guessed window as `context ~9%` and `11.5k / ~128k`, with "window not confirmed" and an explanation in its details, in a neutral tone and without the /compact hint. A guess the prompt outgrew shows tokens alone. The stored turn context keeps the mark (`windowEstimated`) so a reload, a compaction estimate and the inspector's session context read the same way. The run view's recorded-window reader accepts `"estimated"` windows instead of dropping them.
