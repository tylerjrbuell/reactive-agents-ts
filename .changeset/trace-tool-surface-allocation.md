---
"@reactive-agents/trace": minor
---

`tool-surface-resolved` trace events can now carry the tool schema allocator's `allocation` record: each tool's presentation (`full`, `compact` or `index`), the rule that chose it, its wire tokens, and the spent, budget and overrun totals. The trace keeps a well-formed record and drops a malformed one.

The field is optional, so older traces read unchanged. New exports: the `surfaceAllocation` reader (returns `undefined` when no allocation was recorded), the `isToolSurfaceAllocation` guard, and the re-exported core types `ToolSurfaceAllocation`, `ToolAllocationRecord`, `ToolPresentation`, `ToolAllocationReason` and `ToolAllocatorMode`.
