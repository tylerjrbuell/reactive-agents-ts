---
"@reactive-agents/cortex": patch
---

Fix Reflex post-run output delivery, durable queued-wake + busy/paused Home Chat fallback (reusing `cortex_queued_wakes`), live `POST /api/reflexes/:id/run` endpoint + TriggersPanel "Run now" button, live `chat` WS `turn-started`/`turn-ended` sync in Home Chat and `/chat`, and durable C1 WorkItem Inbox delivery.
