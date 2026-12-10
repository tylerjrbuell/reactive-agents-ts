---
"@reactive-agents/reasoning": patch
---

The exit gate now records execution-outcome claims ("all tests pass" with no executor run) as data in an optional `outstandingClaims` field on the `exitGate` step record (`item`, `phrase`, `tools`), beside the unchanged `outstanding` strings. The unverified-execution-claim rule reads that field instead of parsing the claim wording back out of the outstanding text, so a wording edit can no longer silently disable it. Model-visible text and `outstanding` are byte-identical. A correction record persisted before this change has no `outstandingClaims`, so it yields no standing claim when a run resumes.
