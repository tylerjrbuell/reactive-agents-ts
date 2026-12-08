---
"@reactive-agents/runtime": minor
---

`.withBudget({ costLimit, strict: true })` is an opt-in hard cost ceiling for a run. Each model call is priced before it runs, then lowered to fit what is left of `costLimit` or refused, and the run ends `budget_exceeded` instead of going one call over. `strict` needs `costLimit` (the wither throws without it), is accepted by the agent config (`budget.strict`), and a non-strict budget is unchanged. Prices you set with `withModelPricing` / `withDynamicPricing` are used by the ceiling, and a model with no known price is refused rather than guessed. Sub-agents (`spawn-agent` and `.withAgentTool`) run under a strict ceiling of what the parent run has left, share the parent's user prices, and are not started when the allowance is already spent; a child's unpriced spend keeps the parent's cost marked incomplete. A `spawn-agents` batch reads the allowance once per child, so together a batch can pass the ceiling; each child stays within its own.
