---
"@reactive-agents/runtime": minor
---

Wire `ToolPolicyGate` at the `@reactive-agents/runtime` composition boundary via `ReactiveAgentBuilder.withPolicy({ tools })`, `RuntimeOptions.toolPolicy`, and `buildToolPolicyLayer`, composing `IdentityService.authorize()`, `CostService.checkBudget()`, per-tool policy/budget rules (`allow`, `deny`, `require-approval`, `maxCalls`, `maxCost`), and optional `ToolApprovalGate` fail-closed.
