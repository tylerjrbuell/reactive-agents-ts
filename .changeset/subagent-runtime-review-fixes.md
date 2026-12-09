---
"@reactive-agents/runtime": patch
---

Sub-agent fixes. `.withAgentTool({ agent: { access: "read-only" } })` now keeps the child read-only even when the agent lists no `tools` (before, the child got every tool). A `spawn-agents` task that is not an object (for example `null`) comes back as a failed result for that task instead of an error that aborted the batch. Two sub-agents with the same name started in the same millisecond now get different agent ids (`sub-<name>-<8 hex>`). A sub-agent stopped when its run ends now has the spend it had made counted in the run's token and cost total (the cost stays marked as a lower bound), and under a strict cost ceiling a sibling spawned right after a child finished is no longer refused or given too small a share because that child's spend was counted twice.
