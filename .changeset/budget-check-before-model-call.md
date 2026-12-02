---
"@reactive-agents/reasoning": patch
---

Run budgets are now checked before each model call. With `.withBudget({ costLimit })` or `.withBudget({ tokenLimit })`, the kernel stops the run before its next think call once the run's metered spend has reached a limit, so the overshoot is at most the one call that crossed the limit. Before, the budget was consulted only when the run proposed an exit, so a run that kept calling tools could run to its iteration cap (a $0.08 cap let ten $0.045 calls through). The run ends failed: the raw reason `budget_exceeded` is kept in `metadata.rawTerminatedBy` and on the terminal ledger verdict, the public `terminatedBy` stays `max_iterations` (a closed set with no budget value), and `BudgetExhausted` is published as before. `.withCostTracking({ perRequest })` is unchanged: it does not refuse an individual call.
