---
"@reactive-agents/cortex": patch
---

The Run view shows the run's sub-agent tree. A Sub-agents card lists every child the run started (name, status, delegation depth, task and how it ended, such as partial or abstained), each linking to its own run view; it reads the `parentRunId`, `rootRunId` and `depth` Cortex already ingests from `AgentStarted` and `AgentCompleted`, so no new events. The trace also labels the sub-agent control calls: `manage-agents` shows its action and child id (for example `manage-agents · steer <id>`), and `spawn-agent` / `spawn-agents` with `background: true` read `spawn-agent · background`.
