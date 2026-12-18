---
"@reactive-agents/eval": patch
"@reactive-agents/benchmarks": patch
---

Lift gate reports can now judge a learner on three numbers: target repair, related-failure transfer and held-out net change, each against a matched arm (same search/retry budget, no failure traces or learned artifacts). Add an optional `learningSplit` to the report JSON (`taskRoles`, `candidateBudget`, `matchedArm`, `source`) and `rax eval gate` prints a LEARNING EVIDENCE section with the matched-arm share of the gain. `@reactive-agents/eval` exports `evaluateLearningEvidence`, `formatLearningEvidence` and the `LearningSplit` / `LearningEvidence` schemas. A learner ledger entry with an incomplete learning-evidence block (any read not measured, or no matched arm) never pins a regression baseline; the eval ledger also books an incomplete learner read `inconclusive` instead of `adopted`. Reports without `learningSplit` produce the same output as before. Measurement only: no gate decision or threshold changed.
