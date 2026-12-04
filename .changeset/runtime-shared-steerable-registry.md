---
"@reactive-agents/runtime": minor
---

`agent.steer(runId, text)` now reaches a live run started by any agent in the same process, not only the agent that started it. This lets per-request agents, gateways and channels steer a run by id. Live run ids are never taken over: if two live runs share an id, the first keeps it. A finished run still answers `no-live-run`.

Remote steering stays narrower than in-process steering. `serveMCP({ steering: true })` lists `steer_run`, but it reaches only the runs that server started (`run_agent` calls with a caller `runId`); any other id answers `no-live-run`, and a `run_agent` `runId` that is live elsewhere in the process is refused as `Invalid runId.`, so a caller cannot learn which runs exist. `serveMCP({ steering: true })` over HTTP without `token` or `oauth` now throws `McpServerConfigError` at construction; pass `allowUnauthenticatedSteering: true` to accept an open endpoint (stdio is unaffected). A failed stream now reports `unconsumedSteering` on `StreamError`, as `StreamCompleted` does.
