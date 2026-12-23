---
"@reactive-agents/tools": patch
---

Add a budget-neutral approval decision path. `ToolPolicyGate` gains an optional `inspect` (same rule and `effects` resolution as `evaluate`, never touches usage budgets), `inspectToolPolicyGate` is its fail-closed wrapper, and `combineApprovalVerdict` is a pure combiner that merges the policy decision with tool-definition `requiresApproval` inputs (a policy `allow` never lifts them). Additive only; `ToolService.execute` is unchanged.
