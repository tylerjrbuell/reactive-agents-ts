---
"@reactive-agents/core": minor
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

`terminatedBy` now reports `budget_exceeded` when a budget limit stops a run (#527).

A strict `.withBudget({ costLimit, strict: true })` refusal, where one call's worst case is above the limit, used to read `max_iterations` on `run()`, `runStream()` and `rax run --agent`, while the error text said `budget_exceeded`. The closed `TerminatedBy` set in `@reactive-agents/core` gains the member `"budget_exceeded"`, and `deriveTerminatedBy` maps the raw `budget_exceeded` reason to it. `rawTerminatedBy` is unchanged. The run still ends failed with `goalAchieved: false`, and a bare builder still rejects. The compose killswitch `budget-limit:` family keeps `max_iterations`.

If you switch exhaustively on `TerminatedBy`, add the new case.
