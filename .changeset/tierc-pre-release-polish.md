---
"@reactive-agents/tools": patch
"@reactive-agents/runtime": patch
"@reactive-agents/ui-core": patch
---

Pre-v0.24.0 Tier C surgical polish:

- **tools:** Classify `curl -D -` / `--dump-header -` / `/dev/null` and `-o /dev/null` as read-only while continuing to gate file writes and mutating HTTP methods; distinguish safe bash here-strings (`<<<`) from multi-line heredocs (`<<`) while classifying destructive command substitution inside `<<<` as destructive; classify POSIX `exit`/`return` flow-control builtins as read-only.
- **runtime:** Credit deterministic `input-prefetch` `file-read` evidence (clean non-empty call, zero failures, passing verifier, zero missing deliverables or uninspected spills) as `tool-grounded` in `deriveRunCheckResult`.
- **ui-core:** Replace the generic 6-clause catch-all `partially-grounded` receipt explanation in `receiptViewOf` / `answerFlagOf` with the exact predicate(s) that lowered grounding so receipts never contradict `verifierVerdict` or `toolCallStats`.
