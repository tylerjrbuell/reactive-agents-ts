---
"@reactive-agents/reasoning": patch
"@reactive-agents/trace": patch
"@reactive-agents/judgment": patch
---

Frontier-tier (Haiku) runs now cache their stable prefix and no longer die on an exhausted output budget.

- The kernel sends `stableMessageCount` on every think call, so the Anthropic adapter caches the thread before the per-iteration guidance tail (#355).
- `LLMOutputBudgetExhaustedError` is recovered once per run by raising the output budget; a second exhaustion ends the run with `errorClass: "output-budget-exhausted"` (#357).
- Hosted providers now reserve thinking headroom in the think budget (mid tier 2000 → 8000). `max_tokens` is a ceiling; local and Ollama budgets are unchanged.
- `rax-diagnose cause` names the sub-cause and `attribute` reports `harness:output-budget-exhausted` instead of `environment:provider-error`.
- `@reactive-agents/judgment` maps the new error to `JudgmentBadResponse`.
