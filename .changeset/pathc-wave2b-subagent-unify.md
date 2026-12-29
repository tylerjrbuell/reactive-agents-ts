---
"@reactive-agents/runtime": patch
"@reactive-agents/cortex": patch
---

Sub-agents: `.withAgentTool` now settles through the shared spawn-agent path (a crashed child folds its real spend; results carry `stepsCompleted`). Cortex: an active sub-agent no longer shows as idle in the floating Agents popover, and tool-call-synthesized sub-agent rows are removed.
