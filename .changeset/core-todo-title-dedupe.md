---
"@reactive-agents/core": patch
---

Todo de-duplication no longer drops per-item plan steps. `isNearDuplicateTitle` treats two equal-size titles that differ by exactly one content word ("Research XRP market trends" vs "Research Bitcoin market trends") as distinct steps, and `normalizeTitle` drops the whole `using tool: X` hint, including the word `using`. Real rephrasings ("Fetch prices" vs "Fetch the prices") still dedupe. New export `isOneTokenSwap` is the shared one-word-swap rule.
