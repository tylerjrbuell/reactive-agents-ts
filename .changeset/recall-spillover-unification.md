---
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
---

Unify `recall` and `RunLedger`/`ResultStore` spillover (`res_<hex>` + `_tool_result_N`) onto the single per-run scratchpad lookup boundary, prevent `projectResultsStage` from re-spilling bounded `recall` output, heal `recall` key aliases (`result_ref`, `ref`, `id`, `name`, `entry`, `entry_key`), `content`-as-key reads, and `key` + read-flags + stray-`content` calls while protecting auto-stored harness keys from accidental overwrite, cap single `recall` reads at 16KB with 50% context headroom and strict JSON pagination hints, and preserve complete-preview trailers without baiting redundant `recall` calls.
