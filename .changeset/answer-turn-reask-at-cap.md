---
"@reactive-agents/reasoning": patch
---

Fix: a run whose last think call (the budget's answer turn, tools withheld) slipped into a tool call no longer ends at the iteration cap with an empty output. The kernel now makes exactly one more think call as the re-ask (tools withheld, plain-text instruction) when the run holds tool evidence and nothing else is owed. If that call also slips, the run ends `max_iterations` with the gathered evidence attached, as before. A run whose answer turn answers makes no extra call. Note: such a run can now make one think call past `maxIterations`.
