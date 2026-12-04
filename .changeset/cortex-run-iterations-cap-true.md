---
"@reactive-agents/cortex": patch
---

The chat footer and the budget-stop card show the run's real iteration count against its cap ("10 of 10 iterations") instead of the number of loop rows drawn for the last leg of an approval-resumed run. The turn keeps the terminal `metadata.iterations` and the largest cap the stream reported, and the footer's step count no longer falls back to the iteration count when `stepsCount` is absent. A turn reloaded from storage still shows the loop-row count, because the stored row carries no iteration count.
