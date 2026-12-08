---
"@reactive-agents/reasoning": patch
---

The kernel treats `manage-agents` (list, steer, stop, await a run's own sub-agents) as parallel-safe, like `spawn-agent` and `spawn-agents`, so several `manage-agents` calls in one model turn run as one batch instead of being serialized.
