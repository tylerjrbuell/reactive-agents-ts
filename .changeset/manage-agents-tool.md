---
"@reactive-agents/tools": minor
---

New `manage-agents` tool definition: one tool a parent agent uses to manage the sub-agents it started in this run. Actions: `list` (id, name, status, task, elapsed), `steer` (send a message the child reads at its next iteration), `stop`, and `await` (wait for one child, or all background children, with a timeout of up to 300000 ms). Export `createManageAgentsTool()`, `createManageAgentsHandler(handler)` and the `ManageAgentsHandler` type to wire it. `spawn-agent` and each `spawn-agents` task also take `background: true`, which starts the child and returns `{ childId, name, status: "running" }` at once (`BackgroundSpawnResult`); collect the result with `manage-agents`.
