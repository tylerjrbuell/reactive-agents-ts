---
"@reactive-agents/tools": patch
---

The `spawn-agent` and `spawn-agents` tools now show the parent model an optional `access` parameter (`inherit` or `read-only`; per call for `spawn-agent`, per task for `spawn-agents`). The runtime already honoured it, but the model never saw it. The description says the model can only tighten the developer's access policy, never loosen it.
