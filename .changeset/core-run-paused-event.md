---
"@reactive-agents/core": minor
---

Add the `RunPaused` agent event: a run that stops at a tool-approval or user-interaction gate and will resume later. It carries the gate kind, the gated tool name or interaction kind, the iteration count and the delegation-tree ids. It is not a terminal outcome and is separate from `AgentPaused` (the kill-switch pause).
