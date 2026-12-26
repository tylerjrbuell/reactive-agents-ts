---
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
"@reactive-agents/cortex": patch
---

Fix `discover-tools` lexical ranking, truthful loaded/visible status, disabled built-in reporting, and context-window output-budget/headroom accounting:

- **tools**: Split query tokens on `[-_/]` and camelCase boundaries, normalize basic plurals, expand crypto/price domain synonyms, support optional `alreadyVisible` (`[already callable]`, compact miss fallback) and `unlistedTools` (honest disabled built-in reporting).
- **reasoning**: Wire active wire output budget into projection capability, cap `keepWithinHeadroom` at `0.75 * inputBudget` and `recencyBudgetChars`, tighten `recencyBudgetCharsForWindow` to a bounded fraction of `inputBudget`, lower default `compactionTriggerRatio` to `0.85`, and wire `alreadyVisible` and `unlistedTools` into `makeDiscoverToolsHandler`.
- **runtime**: Forward `options.focusedTools` through `createRuntime` and `createLightRuntime` so non-focused allowed tools stay deferred behind `discover-tools` on iteration 0.
- **cortex**: Expose safe read-only built-ins (`crypto-price`, `http-get`) as lazy-discoverable under `auto` and `answer-for-me` postures without pinning them on iteration 0 (`focusedTools`), while keeping `code-execute` excluded.
