---
"@reactive-agents/gateway": minor
"@reactive-agents/cortex": minor
---

Schedules take an optional per-schedule `graceMs` for missed runs, and `evaluateCommandPrecheck` runs a shell command that decides whether a trigger should wake a model at all. Cortex now runs saved reflexes (schedules, pollers, watches, sockets, webhooks and events) in a live supervisor that applies both.
