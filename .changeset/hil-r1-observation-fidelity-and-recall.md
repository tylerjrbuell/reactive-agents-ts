---
"@reactive-agents/core": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/tools": patch
---

Fix observation blindfolding across file/search tool results, restore monotone tier preservation budgets, and tokenize in-entry `recall(key, query)` search.

- Unwrap structured `file-read`, `grep`, and `list-directory` envelopes before generic object compression with a 1-line header + clean content, and pass through caller-bounded `file-read` ranges (`<=250` lines and `<=16,000` chars) directly instead of crushing them to a 4-line `Type: Object(...)` preview.
- Delete the `--flag` forward scan in `buildPlainTextToolPreview` (retaining only true box-drawing / separator banner skipping via `isMostlyBannerLine`) and raise the plain-text line clip from 120 to 300 chars so substantive lines of Markdown, code, and CLI output are no longer deleted as decorative banners.
- Restore monotone non-decreasing tool-result preservation budgets across tiers (`local`: 3,000 chars / 20 items, `mid`: 6,000 / 40, `large`: 12,000 / 80, `frontier`: 20,000 / 120) in `@reactive-agents/core` (`TIER_TOOL_RESULT_PRESERVE`) and `@reactive-agents/reasoning` (`CONTEXT_PROFILES` and `assembly/capability.ts`), and emit an `observation_fidelity` guard-fired trace activity signal when unwrapping, passing through a bounded read, or preserving within the widened tier budget.
- Replace literal full-phrase substring matching in `recall(key, query)` in-entry search with tokenized multi-word matching ranked by distinct matched query tokens, exact-phrase boost, and deduplicated `±1` line context.
