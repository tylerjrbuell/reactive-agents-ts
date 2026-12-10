---
"@reactive-agents/runtime": patch
---

`.withDynamicSubAgents({ timeoutMs })` (agent file `dynamicSubAgents.timeoutMs`) sets the tool timeout for blocking `spawn-agent` / `spawn-agents` calls, for the parent and for nested children. Unset keeps the new defaults (10 min and 15 min).
