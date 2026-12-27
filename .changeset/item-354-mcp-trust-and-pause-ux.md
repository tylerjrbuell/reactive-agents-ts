---
"@reactive-agents/runtime": patch
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/ui-core": patch
"@reactive-agents/cortex": patch
---

Fix repeat-approval pauses and `calls_used: 0` (forward `sessionId` across `approveRun` resume, strip per-session scratch `workspaceRoot` on global grants, match single-tool MCP grants on unknown-effect calls, bound stale `GrantExpired` reporting, and dedupe `grantExpirations` per round), default user-installed MCP servers to `trustMode: "trust-hints"` in `auto`/`answer-for-me` with `definitionsHash` rug-pull protection, preserve pre-pause tool work and todo items in Cortex Chat across approval pauses and reloads, polish ApprovalCard/ApprovalSplitActions copy, and trim the built-in `cortex` skill below the 32K local-model token cap.
