---
"@reactive-agents/cortex": patch
---

Add a thin, strictly read-only Bot Inbox projection (`/api/bot-inbox`, `/api/bot-inbox/work-items/:workItemId`, and `/inbox` UI route) that reads `WorkItem`, `DecisionGate`, `WorkItemTransition`, and `StimulusEvaluated` facts directly from C1 `RunLedger` SQLite stores (`runs.db`) via `@reactive-agents/runtime` without introducing a second database or mutation endpoints (Train 4 Slice 5).
