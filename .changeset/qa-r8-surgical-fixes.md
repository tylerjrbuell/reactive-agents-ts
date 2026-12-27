---
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/ui-core": patch
"@reactive-agents/cortex": patch
---

QA Round 8 surgical fixes:
- Honor `mcpTrustMode` (`trust-hints` and `read-only-server`) when matching `effectCeiling: "read"` MCP TrustGrants for ask-mode servers whose static effect is `"unknown"`, while preserving Safe Floor and `annotationsHash` rug-pull protection, and align `ui-core` `mcp-tool` grant ceilings.
- Execute all individually-approved `batchItemDecisions` atomically in a single resume pass with scoped `approvalBypass` cleared immediately before any subsequent iteration.
- Route `SubAgentSessionSheet` live steering to `POST /api/chat/sessions/:sessionId/chat/steer` with `{ text, runId }` and surface non-2xx/refusal errors truthfully instead of claiming guidance was sent.
- Emit `cortex.resource.changed` (`resource: "approvals"`) on live/sub-agent approval waits and sync Chat SSE `ApprovalRequested` events into `$pendingApprovals` immediately for the `Agents` popover and `SubAgentSessionSheet`.
- Polish Cortex UI: eliminate vertical overflow on the `Permissions & Shell` modal tab at `1280x720` and `1440x900`, portal `ApprovalSplitActions` with viewport-aware upward flip above `BottomInputBar`, consolidate `ServerDetail` `trustMode` saves to one save/toast, fold raw `{"childId":...}` JSON behind an optional details toggle in `ReactLoopRows`, and clear stale `"Autonomous run in progress..."` summaries on terminal runs.
