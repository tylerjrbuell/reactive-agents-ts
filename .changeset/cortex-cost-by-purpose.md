---
"@reactive-agents/cortex": patch
---

Cortex shows where LLM spend and tokens go. A run's **Summary** tab has a **Cost by purpose** section: the run's tokens and dollars split by what each model call was for (reasoning, planning, synthesis, extraction, classification, verification), with the models behind them. The new **Costs** page (`/runs/costs`, a button on the Runs page) rolls the same numbers up over the last 7, 30 or 90 days by purpose, model, agent or day.

Spend the recorded calls do not cover (the background debrief call) shows as **Unattributed**, so every breakdown adds up to the run's billed total. A call with no known price makes the spend a lower bound (`≥ $0.012`) while its tokens stay exact; a free local model shows its tokens and `$0`. New read-only endpoints `GET /api/costs/rollup` and `GET /api/runs/:runId/cost-breakdown`. Budgets and alerts are not included.
