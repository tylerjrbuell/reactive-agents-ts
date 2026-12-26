---
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/cortex": patch
---

Fix Cortex Autonomics root failure modes and `repetition_guard` deduplication:
- Classify read-only `base64` decode/encode pipes as `read` (preserving `-o`/`--output` and secret-path boundaries) and `/tmp/<file>` scratch output redirects as `write`.
- Deduplicate `shell-execute` calls without cosmetic `label` mismatches and treat non-zero exit observations as failures so retries with fixed expressions are not blocked by `repetition_guard`.
- Preserve grounded partial evidence on `stall_deliverable` handoffs and exhausted `thinking-runaway` runs instead of discarding gathered tool observations.
- Resolve autonomic run prompts through a non-empty fallback chain (`prompt > task > manifest.description > description > systemPrompt`), persist and forward autonomic `workspace` cwd, and avoid unconditionally gating read-only `shell-execute` under headless `auto` posture.
