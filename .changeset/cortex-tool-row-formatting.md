---
"@reactive-agents/cortex": patch
---

Cortex chat tool rows read cleanly: the MCP server shows as a muted `server/` prefix, arguments are a muted `key=value` line (cut with an ellipsis, full text on hover) with space before the duration, and results no longer show the kernel's `[<tool> result — compressed preview]` wrapper or markdown markers in the collapsed row.
