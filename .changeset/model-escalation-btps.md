---
"@reactive-agents/core": minor
"@reactive-agents/reasoning": minor
"@reactive-agents/runtime": minor
---

Opt-in model escalation: keep easy turns on a local model and spend on a stronger one only when the run is in trouble.

`.withReasoning({ modelEscalation: { model, maxEscalations?, entropyThreshold?, stallIterations?, emptyArgsTurns? } })` continues a run on a stronger model of the same provider when entropy, stall (no progress) or repeated empty-argument tool calls fire, before the matching early stop or abort is honored. The move happens at most `maxEscalations` times (default 1) and never reverses. It is recorded as a `model-escalation` RunLedger entry and as `TrustReceipt.modelEscalation` (`fromModel`, `toModel`, `reason`, `iteration`). Off by default: with the option unset, requests, ledger and receipt are unchanged. Cross-provider escalation is not supported yet, and the entropy trigger needs reactive intelligence.
