---
"@reactive-agents/core": minor
---

`ToolSurfaceResolvedEmitted` gains an optional `allocation` field: the tool schema allocator's decision for the turn. Each entry gives a tool's `presentation` (`full`, `compact` or `index`), the `reason` the allocator chose it, and its wire `tokens`. The field also carries the `mode` plus `spent`, `budget` and `overrun` totals. New exported types: `ToolPresentation`, `ToolAllocationReason`, `ToolAllocatorMode`, `ToolAllocationRecord`, `ToolSurfaceAllocation`. The change is additive. Existing producers compile unchanged, and the field is absent when no allocation ran.
