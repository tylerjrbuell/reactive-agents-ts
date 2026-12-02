---
"@reactive-agents/reasoning": patch
---

A resumed or forked run now reports the iteration cap it actually enforces. The checkpoint's `meta.maxIterations` (the origin run's cap) used to survive the resume, so `ReasoningIterationProgress.maxIterations` and the arbitrator's budget input read the origin's cap (for example "Iterations 4 of 8") while the kernel loop stopped at the fork's cap of 5. On resume the kernel now adopts this run's cap into `meta.maxIterations`, so there is one cap and every reader sees it.
