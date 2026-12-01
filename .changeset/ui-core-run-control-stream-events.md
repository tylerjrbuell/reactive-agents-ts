---
"@reactive-agents/ui-core": patch
"@reactive-agents/cortex": patch
---

`UiStreamEvent` now has typed `RunControlRequested` (`kind`, `requestedAt`) and `RunControlApplied` (`kind`, `requestedAt`, `appliedAt`, `latencyMs`) members, matching the runtime stream. `kind` is `"pause" | "stop" | "terminate"`. Cortex chat reads them through typed `case` branches instead of matching on the tag name.
