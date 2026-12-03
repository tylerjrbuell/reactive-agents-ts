---
"@reactive-agents/reasoning": patch
---

A run stopped by a compose killswitch (`budgetLimit()`, `timeoutAfter()`, `maxIterations()`, `watchdog()`, or a `requireApprovalFor()` denial) now ends failed, with either `onTrigger` verb. Before, the default `"stop"` verb ended the run as done. The harness then shipped the last tool result as the answer, so the run reported `success: true`, and a durable run counted as completed with no stop record. Now the output is empty, and `error` names the stop and what the run attempted. The raw terminal reason (`budget-limit:…`, `timeout-after:…`) is unchanged. `terminalOutcome.authority` now names the limit: `budget`, `timeout`, `strategy-exhausted`, `guard:watchdog` or `guard:approval_denied`. Before, a timeout, watchdog, cap or approval stop read `unclassified:<reason>`. A custom hook's own stop reason is unaffected.
