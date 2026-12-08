---
"@reactive-agents/runtime": patch
---

Sub-agent fixes. Delegation-call telemetry counts only `spawn-agent` and `spawn-agents`, not `manage-agents`. A sub-agent's checkpoint no longer reaches its parent's controller, so it cannot replace the parent's resume snapshot. Under a strict cost ceiling (`.withBudget({ costLimit, strict: true })`), sub-agents that run concurrently (separate spawn calls, `.withAgentTool()` calls) now draw from one per-run reservation pool: each reserves its share at spawn, a spawn with nothing left to reserve is refused, and the unused part is released when the child ends.
