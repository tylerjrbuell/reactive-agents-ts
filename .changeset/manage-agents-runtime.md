---
"@reactive-agents/runtime": minor
---

With `.withDynamicSubAgents()`, a model can now start a sub-agent with `background: true` on `spawn-agent` or `spawn-agents` and get `{ childId, name, status: "running" }` back at once; the child keeps running after the tool call returns. A new `manage-agents` tool (registered next to the spawn tools, and given to a sub-agent only when it may spawn) lists the run's sub-agents, steers or stops one by id, and awaits one or all background children (returning results in the shape a blocking spawn returns; on timeout it names the children still running). Only a run's own sub-agents are reachable. A background child ends when the run that started it ends. Under a strict cost ceiling (`.withBudget({ costLimit, strict: true })`) a background spawn is refused with a failed result and nothing starts. `RunHandle.children()` still lists only live sub-agents.
