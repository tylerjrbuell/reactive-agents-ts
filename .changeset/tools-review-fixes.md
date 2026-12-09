---
"@reactive-agents/tools": patch
---

New exports: `SPAWN_AGENT_TOOL_NAME`, `SPAWN_AGENTS_TOOL_NAME` and `MANAGE_AGENTS_TOOL_NAME` (the delegation tool names, importable without hard-coding strings), and `isBackgroundSpawnResult(value)`, a type guard that tells a background spawn start from a blocking sub-agent result. Doc fixes: the `spawn-agent` doc comment sits on the right function, and the `childId` format is stated correctly.
