---
"@reactive-agents/cortex": patch
---

Fork from here keeps working after the first fork, with no Cortex override: the framework now keeps a finished run's checkpoint for every iteration by default (`retention.compactCheckpoints` is `false`), so Cortex no longer sets `retention` on durable runs and an explicit `durableRuns.retention` in a saved config still applies. The "No saved state" message for a run made by an older version now says so, and numbers iterations the way the run view does (1-based). The Fork drawer and lineage header now word the iteration cap as what it is for a fork: how many more iterations the fork may run after the fork point (the forking agent's `maxIterations` counted from there), while a Rerun's cap stays the run's total. The chat turn's usage line now wraps at phone width instead of clipping the turn's right edge.
