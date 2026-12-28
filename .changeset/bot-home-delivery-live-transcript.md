---
"@reactive-agents/cortex": patch
---

Cortex Bot Home: autonomous runs (cron, Reflex, heartbeat, manual Run now) now share one post-run delivery path that reports the real outcome (a failed or `max_iterations` run is never labelled "completed"), posts a single self-contained report turn into Home Chat with live WebSocket and unread updates, and no longer double-posts a passive stub. The autonomous-run drill-in sheet shows the live hydrated transcript instead of a static placeholder, and Steer now reaches the running agent (`POST /api/runs/:runId/steer`). `<agent_message>` envelopes render as structured cards through one canonical parser, and Home Chat gains a multi-agent comms and wake protocol so it synthesizes Reflex and worker outcomes instead of re-running the task.
