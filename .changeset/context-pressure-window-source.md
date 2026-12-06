---
"@reactive-agents/core": patch
"reactive-agents": patch
---

`ContextWindowSize.source` gains `"estimated"`: the framework's fallback window for a model with no known window (a guess, not a measurement). The `ContextPressure` event gains an optional `windowSource` field with the same members, so a context-pressure reading built on a guessed window can be shown as unconfirmed (for example "~9% of 128k (window not confirmed)") instead of being withheld. Additive: existing producers compile unchanged and the field is absent on them.
