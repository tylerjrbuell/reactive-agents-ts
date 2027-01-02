---
"@reactive-agents/reasoning": patch
"@reactive-agents/trace": patch
---

Long-horizon wrap-up synthesis, KV-cache-stable observation masking, recall headroom & conversational spill grounding fixes:

- **Reactive wrap-up cue & bounded `max_iterations` synthesis**: inject a self-retiring trailing volatile budget cue only when `remainingIterations <= 2`; run one bounded, KV-cache-preserving final synthesis pass (`maxTokens: 2048`, `thinking: false`, bounded timeout) when `max_iterations` is hit with gathered evidence and empty output, while keeping `terminatedBy` and receipt verification honest and preventing stale interim preamble text on synthesis timeout.
- **Write-once immutable observation masking & `history-prefix-churn` trace lint**: keep masked observation placeholders byte-identical across turns and gate batched masking sweeps behind context-pressure thresholds (`>= 55%`) so turns between sweeps stay append-only with warm KV caches; add the deterministic `history-prefix-churn` rule in `@reactive-agents/trace`.
- **`recall` headroom & zero double-truncation**: compute `recall` context headroom from the actual projected prompt utilization rather than cumulative unmasked history, and prevent tool-result spillover/clipping from re-wrapping or truncating `recall` chunks below their reported range.
- **Turn-0 `Goal:` dedup & conversational spill advisory**: omit the redundant `Goal:` tail message on Turn 0 when `messages[0]` already holds the exact task, and degrade uninspected spilled docs/prose observations on conversational turns to `warn` (`verified: false`) instead of hard-failing the user's answer.
