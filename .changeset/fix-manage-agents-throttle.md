---
"@reactive-agents/reasoning": patch
"@reactive-agents/tools": patch
"@reactive-agents/runtime": patch
---

Fix overly aggressive `manage-agents` throttling in the kernel guard pipeline and harden `manage-agents` multi-agent supervision:

- Key `manage-agents` guard targets by `(action, id)` instead of `id` alone so `list`, `steer`, `await`, and `stop` on the same child do not collide.
- Bypass stale `duplicateGuard` replay when prior `list`/`await` results show running children or after child lifecycle changes (`spawn-*`, `steer`, `stop`), while still replaying terminal results and catching degenerate loops (hammering ended/missing children or excessive unchanged polls).
- Preserve `running` children and `next` guidance in `delegationResultForDisplay` on partial `await` batches.
- Defensively normalize whitespace/casing and finite `timeoutMs` in `parseManageAgentsArgs`.
- Include already-finished background children in `await` (no `id`), deduplicate `list` entries, add actionable `next` guidance and elapsed/timeout details, and list finished child IDs on unknown/missing ID errors.
