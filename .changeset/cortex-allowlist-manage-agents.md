---
"@reactive-agents/cortex": patch
---

Cortex agents with dynamic sub-agents enabled now get `manage-agents` on their tool allowlist next to `spawn-agent`. Before, the kernel dropped the delegation companion because the allowlist omitted it, so the model could not await the children it spawned.
