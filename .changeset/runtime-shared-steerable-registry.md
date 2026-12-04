---
"@reactive-agents/runtime": minor
---

`agent.steer(runId, text)` now reaches a live run started by any agent in the same process, not only the agent that started it. This lets per-request agents, gateways and channels steer a run by id. Live run ids are never taken over: if two live runs share an id, the first keeps it. A finished run still answers `no-live-run`.
