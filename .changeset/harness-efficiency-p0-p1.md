---
"@reactive-agents/llm-provider": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/tools": patch
---

P0/P1 harness efficiency and correctness fixes (#503):

- **Current-turn context pressure gate (`resolve-think-surface.ts`):** Measure pressure against projected current-turn occupancy (`estimateTokenCount(turnMessages)`) instead of cumulative `state.tokens`, preventing false pressure-critical tool narrowing after approval resume.
- **Recall-overflow deadlock fix (`ref-grammar.ts`, `think-guards.ts`):** Recognize `STORED_RECALLABLE_REF` (`result_ref="_tool_result_..."`) in `recallKeyVisibleInWindow` even when `recall` is not yet on the wire.
- **Budget-overrun schema compaction (`tool-schema-allocator.ts`):** Degrade non-essential disclosed schemas from `full` to `compact` when `spent > budget`, leaving pinned, harness, and promoted tools untouched.
- **OpenAI `gpt-6*` family (`capability.ts`):** Extend `isOpenAIMaxCompletionFamily` to `/^(gpt-[56]|o\d)/` for `max_completion_tokens`.
- **Step reflection & tool discovery (`unresolved-steps.ts`, `discover-tools.ts`):** Tighten unresolved-step handling and `discover-tools` behavior.
