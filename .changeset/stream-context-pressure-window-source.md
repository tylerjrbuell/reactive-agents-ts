---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

The `ContextPressure` chunk on `agent.runStream(..., { density: "full" })` now carries an optional `windowSource` (`"provider" | "capability" | "declared" | "estimated"`), copied from the core event. `"estimated"` means the reading is measured against the framework's fallback window for a model with no known window, so a UI should label it unconfirmed instead of showing it as a confirmed fill level. An unrecognized value is dropped. Streams for models with no known window now include these estimated readings where before they had none.
