---
"@reactive-agents/tools": patch
---

Background spawn results now carry a `next` step telling the model to call `manage-agents` with `await` before it answers (`backgroundNextStep(childId)`, exported). `spawn-agents` accepts a top-level `background` default for every task that sets none; a task's own `background` wins. The spawn-agent, spawn-agents and manage-agents descriptions say a background child returns its id at once and must be awaited before answering.
