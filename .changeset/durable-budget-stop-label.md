---
"@reactive-agents/runtime": patch
---

A durable run's stop record now names the real cause. A run stopped by its token or cost budget (`.withBudget`, or the `budgetLimit()` killswitch) reports `stop.kind: "budget"` with `stop.reason` `"budget_exceeded"` (or `"budget-limit:tokens:used/max"` / `"budget-limit:cost:..."`), where it used to say `"max_iterations"` and hosts told the user the run hit its iteration limit. An iteration cap still reports `"max_iterations"`. A `timeoutAfter()` killswitch stop now reports `stop.kind: "timeout"` (reason `"timeout-after:<duration>"`) instead of `"error"`. The cause is read from the kernel's raw terminal reason; the public `terminatedBy` is unchanged.
