---
"@reactive-agents/core": minor
"@reactive-agents/tools": minor
"@reactive-agents/reasoning": minor
"@reactive-agents/runtime": minor
---

Wire the opt-in `answer-for-me` 3-tier `ApprovalDecider` cascade into the converged approval gate by reusing `@reactive-agents/judgment` (`JudgmentService`) and System One backends, with a deterministic Tier-2 hard red-line floor, fail-closed human/headless fallback, typed `ApprovalJudged` EventBus and `approval-judged` RunLedger audit facts, and single-prompt per-call pre-approval handoff from the kernel gate to `ToolService.execute`.
