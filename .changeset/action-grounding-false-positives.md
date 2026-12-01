---
"@reactive-agents/core": patch
---

Action grounding: two false positives fixed. `requestedChange` no longer reads directory navigation ("Can you change dir?", "change into the photos folder") as a change request; renaming a directory still counts. `claimedChange` no longer reads a question ("Has the config been updated?") or an embedded question ("determining what has changed") as a completed-change claim; "Here is what was changed" still counts. Both the opt-in `actionGrounding` gate and `rax-diagnose`'s ungrounded-success cause read this rule.
