---
"@reactive-agents/cortex": patch
---

Sub-agent tool access in Cortex: the Lab Sub-agents section can set `dynamicSubAgents.tools.access` (read-only children get only tools known not to mutate external state) and `agent.access` on named local sub-agents. The value round-trips through run bodies, saved config and agent files into the built agent. `dynamicSubAgents.charter` (the delegate charter that opens each child's prompt) is a toggle too; only the opt-out is stored.
