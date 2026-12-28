---
"@reactive-agents/reasoning": patch
---

Improve stepwise efficiency (`SpS` / `BTpS`) across mid-tier and local models (HIL R4A):

- Compact pinned domain tool schemas on `mid` tier and `<= 32,768` context windows while preserving Rule 2 automatic promotion to `full` on argument validation errors.
- Synchronize `RunContract` assessment immediately after Turn-0 `input-prefetch` so prefetched `file-read` calls satisfy `[tool:file-read]`, and replace the `restateTask` full-task duplicate in `volatile-tail` with a concise one-line marker.
- Cap consecutive `isRefusedOnlyPass` stall holds at 2, count `repetition_guard` per distinct target, compact repeated identical guard refusal warnings, and fix first-slip `answer-turn-tool-call` re-ask recovery for both text-extracted and native tool calls on `stall_deliverable` / `budget_answer_turn` answer turns.
- Remove the no-effect `recentObservationsLimit` field from `ContextProfileSchema`, mark rejected/0-fire opt-in switches (`leanFinalTurn`, `wrapUpReserve`, `todoWrapUp`, `planRecon`) `@deprecated`, and replace stale `file:line` signal origins with `module:symbol` origins.
