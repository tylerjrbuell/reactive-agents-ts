---
"@reactive-agents/runtime": minor
---

A parent run can now see and steer the sub-agents it started. `runStream()`'s handle gains `children()` (the live sub-agents of that run: id, name, task, status, startedAt) and `child(id)` (steer, stop, pause, resume, status). Sub-agents started by `spawn-agent`, `spawn-agents` and `.withAgentTool()` each get their own run controller and register under a stable id for as long as they run; a steer arrives at the child's next iteration like a top-level steer, a stop ends it with a failed result, and only the spawning run's handle can reach its children. A parent stop, terminate or pause still reaches its children. The child's steering and control requests appear on the bus under the child's task id (`UserSteeringQueued`, `UserSteeringApplied`, `RunControlRequested`, `RunControlApplied`). One fix rides along: a steer sent to a parent is no longer taken by its sub-agent's kernel. Blocking spawn results are unchanged for the model.
