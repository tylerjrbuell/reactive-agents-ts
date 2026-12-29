---
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/cortex": patch
"@reactive-agents/trace": patch
"@reactive-agents/diagnose": patch
---

Catalyst 2.0 Spike 3 surgical reliability & attribution fixes:
- `tools`: close residual glued short-option git-ref false positive (`-brefs/heads/main`) in `shell-command-segments.ts` and add a bounded, workspace-confined nearby-entries hint on `file-read` `ENOENT`.
- `reasoning`: add bounded `mcpSchemaCircuitBreakerGuard` so repeated identical schema-invalid MCP calls trip cleanly after returning the 1-line repair-not-refuse hint on initial failure.
- `cortex`: allow `cortex(op="mcp.test")` to accept `serverId` alongside backward-compatible `name`.
- `trace` & `diagnose`: map `terminatedBy="thinking_runaway"` cleanly to `stall-no-progress/thinking-runaway` (`model:stall-no-progress`) instead of `unattributed`.
