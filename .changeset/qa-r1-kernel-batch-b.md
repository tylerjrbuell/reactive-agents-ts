---
"@reactive-agents/reasoning": patch
---

Fix four QA Round 1 kernel verification and tool-surface edge cases:
- Exempt direct capability/availability inquiries from `output-not-shallow-giveup` when unrelated user tools were unused (P1 #4).
- Keep active `RunContract` goal-required tools visible and callable under `disclosure: "discover"` while respecting `allowedTools`/`forbiddenTools` (P1 #6).
- Reject zero-edit prose-only completions on explicit file-modification tasks in `openWork` and terminal verification without breaking read-only explanation/review tasks or `plan` posture (P1 #7).
- Preserve and honor truthful red-line/policy safety refusals after blocked destructive tool calls instead of vetoing them via `harness_deliverable` / `output-is-model-authored` (P2 #9).
