---
"@reactive-agents/eval": patch
---

Learning evidence now reports a billed-token number per read. Each of target repair, related-failure transfer and held-out net change carries `billedTokenOverheadPct`: the mean billed-token overhead over the same conclusive tiers its lift is read on (the lift gate's aggregate rule), or `null` when the read is not measured. The `rax eval gate` LEARNING EVIDENCE rows print it as `billed +X.X%`. The field is optional in the schema, so ledger entries written before it still decode (they print `billed n/a`). It is reported only: no gate decision, threshold or output without a `learningSplit` changes.
