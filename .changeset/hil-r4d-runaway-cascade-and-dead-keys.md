---
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

Break the post-thinking-runaway `4x maxTokens` cascade and remove the dead `todoWrapUp` switch (HIL Round 4D).

- **Post-thinking-runaway cascade suppression (`@reactive-agents/reasoning`):**
  - Bounded `isThinkingRunawayRetry` output budgets by dropping the `+6000` thinking headroom when `thinking: false` is sent (using the tier base think budget with a `2048`-token floor, capped by the normal resolved budget: `7200 -> 2048` on local tier).
  - Suppressed Stage-1 `4x maxTokens` escalation (`7200 -> 28800`) when a post-thinking-runaway retry hits `max_tokens` (either prose CoT dumped into `content` or cut-off tool calls), emitting `guard-fired` (`guard: "runaway_recovery"`, `outcome: "block"`, `reason: "post-runaway-no-escalate"`) and transitioning cleanly to a bounded concise recovery turn or honest exhaustion.
  - On targeted H3 (`qwen3:4b`, `rw-7b` + `rw-2`, `k=5`), eliminated all `28800` escalations and 180s cell-timeout aborts (`3 -> 0` vs R4A, `4 -> 0` vs Phase 0), cutting `iter=1` runaway cascade wall time by `-56.8%` (`166.9s -> 72.15s`).
- **Dead switch cleanup (`@reactive-agents/reasoning`, `@reactive-agents/runtime`):**
  - Completely removed the `@deprecated` 0-fire `todoWrapUp` (`RA_TODO_WRAPUP`) switch and `todo-wrap-up.ts` module across `packages/reasoning` and `packages/runtime/src/engine/execute-run-config.ts`.
