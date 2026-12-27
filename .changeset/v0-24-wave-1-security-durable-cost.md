---
"@reactive-agents/core": minor
"@reactive-agents/tools": minor
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
"@reactive-agents/cortex": patch
---

v0.24.0 Wave 1 security, durable approval, and durability fixes (#621, #632, #644, #646, #655):

- **Fail-closed allow-list intersection & one-hop cold MCP calls (#621):** Disjoint config and behavioral-contract `allowedTools` now intersect to an explicit empty allow-list that fails closed across runtime setup, tool-surface resolution, plan recon, and `evaluateToolPolicy`, instead of widening to unrestricted. `ToolService` exposes `listLazyMCPServers()` so `availableToolGuard` allows direct `<server>/<tool>` calls for registered lazy MCP servers to reach cold auto-hydration without a prior `load_mcp_server`.
- **Immediate sub-agent approval notifications (#632):** Added additive `ApprovalRequestedEvent` to `CoreAgentEvent` and published it from `HumanGate.ask()` onto `EventBus` so Cortex immediately notifies open UI clients when a desk or bot sub-agent enters an approval wait.
- **Bot "Ask me questions" under durable runs (#644):** `GatewayProcessManager` now retains both `awaiting-approval` and `awaiting-interaction` runs via `durableApprovals.keepIfPaused`, deferring completion notices, `run_count` updates, and agent disposal until the paused run is answered and finishes.
- **Durable fork/resume state carry (#646):** `fork()` inherits `userId` and `orgId` from the origin run, persists `modelOverride` on the durable run row so subsequent pauses/answers keep the override, and same-id `resumeRun(id, { extraIterations })` preserves its raised iteration cap across subsequent pauses and answers.
- **Human-approved calls bypass repetition guard (#655):** `repetitionGuard` no longer refuses calls executing under `approvalBypass` on resume after explicit human approval.
