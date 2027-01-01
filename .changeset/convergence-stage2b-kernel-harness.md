---
"@reactive-agents/reasoning": patch
"@reactive-agents/trace": patch
---

Execution Convergence Stage 2B: subtractive kernel guard cleanup, preview floor, honest terminal verdicts, and trace-lint/Chaos lock:

- Prevent calibration overrides from shrinking `toolResultMaxChars` on `>=32k` context models, remove coercive `recall` bait on complete previews, and stop forcing `recall` onto Turn 0 when spillover is file-backed and no prior `recall` call exists.
- Drop stale superseded tool-failure recovery steering, avoid counting healthy `ok: true` evidence turns or distinct-command syntax retries as stalled, enforce strict once-only `exit_gate` `deny-once` without stripping tools or prompt context, and preserve byte-identical `systemPrompt` / `promptPrefixHash`.
- Remove 4x `maxOutputTokens` escalation on 0-tool prose `max_tokens` hits, bounding recovery to at most 1 short turn before terminating cleanly with `thinking_runaway`.
- Reject `status: "success"` when `spilled-observation-inspected` fails on an uninspected truncated payload omitting records or when final output contains placeholder/masking/unresolved-fetch-failure abstentions.
- Add deterministic trace-lint rules (`false-success-uninspected-spill`, `false-success-masked-or-explicit-failure`, `pre-synthesis-context-wipe`, `runaway-max-tokens-escalation`).
