---
"@reactive-agents/reasoning": patch
"@reactive-agents/trace": patch
"@reactive-agents/cortex": patch
---

- Salvage the latest non-empty model deliverable draft in `proposeCapExit` when `budget_answer_turn` ends empty or whitespace-only at `max_iterations` (preserving existing graceful behavior when no prior draft exists).
- Cap consecutive `bookkeeping_refund` grants at 2 per run (resetting after a non-bookkeeping action) so repeated checklist-only turns cannot indefinitely extend iteration budgets.
- Compare tool names via `canonTool` inside `ruleToolNotOffered` so canonicalized/live-authorized MCP tool aliases that executed cleanly do not emit false-positive `harness:tool-not-offered` anomalies.
- Disambiguate persistent Bot worker tools (`spawn_worker`, `list_workers`, `message_worker`, `stop_worker`, `clear_completed_workers`) from ephemeral in-run subagents (`spawn-agent`/`manage-agents`) in Cortex when `dynamicSubAgents` is active, preserving standalone wording otherwise.
