---
"@reactive-agents/core": patch
---

`ToolCallCompleted` gains an optional `replaced?: ToolCallReplacedReason` field, and `ToolCallReplacedReason` is exported from `@reactive-agents/core`. The field marks a replaced call: the harness answered the model's tool call itself instead of running the tool (`"duplicate-replay"`, `"duplicate-refusal"`, `"repetition-guard"`, `"write-before-read"`, `"tool-policy"`). It can appear on both successful and failed outcomes. Absent means the tool ran, the tool itself refused, or the emitter does not set it. Additive: existing producers and readers are unchanged. No emitter sets it yet.
