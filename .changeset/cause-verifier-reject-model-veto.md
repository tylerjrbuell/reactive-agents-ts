---
"@reactive-agents/trace": patch
---

`rax-diagnose cause` no longer reports a model's fabrication veto as an iteration cap. In a run where an earlier turn hit the iteration cap and a later turn's answer was blocked by the verifier (for example `output-not-fabricated-measurement`), the cause read `budget-cap/cap-cutoff`. It now reads `verifier-reject`. The verdict defers to `budget-cap` only when the verifier blocked harness-authored text (`output-is-model-authored` or `handoff-synthesis`).
