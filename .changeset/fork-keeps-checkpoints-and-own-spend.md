---
"@reactive-agents/runtime": patch
---

`agent.fork()` fixes:

- **A finished run stays forkable at every iteration.** Durable-run retention no longer compacts the checkpoints of completed runs by default (`retention.compactCheckpoints` now defaults to `false`). Compaction ran at the start of every run in the store, fork children included, so a run lost all checkpoints but its last right after its first fork, and every later fork failed with "No checkpoint at or before iteration N". Store size stays bounded by `keepCompleted` (50) and `maxAgeDays` (30). Set `compactCheckpoints: true` to trade forkability for a smaller store.
- **A fork child counts only its own spend.** Its `tokensUsed`, `cost`, token and cost budgets and cost reporting cover only the model calls it makes after the fork point. Before, the child reported the origin's spend up to the fork point too, and a budget smaller than that halted it.
- **A fork child gets its own iteration cap past the fork point.** It runs up to the forking agent's `maxIterations` more iterations, even when that cap is below the iteration it forked at. Before, it got only what was left of the origin's cap. `resumeRun` of the same run is unchanged.
- The abstention error no longer ends with a double period when the reason already ends a sentence ("The agent abstained: All done.").
