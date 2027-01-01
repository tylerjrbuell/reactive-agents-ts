---
"@reactive-agents/reasoning": patch
---

Fix thinking-runaway recovery and terminal attribution when 0 OK tool calls have succeeded:

- Gate `W6b-A` reactive `toolChoice: "required"` on `!hasSuccessfulToolCall(state)` (zero `ok: true` tool results) instead of `!hasEmittedAnyToolCall(state)`, so thinking-runaway retries still arm GBNF tool calls after failed tool attempts while leaving `>= 1` OK tool call synthesis and `promptPrefixHash` untouched.
- Stamp `meta.terminatedBy = "thinking_runaway"` unconditionally on exhausted `thinking-runaway` and `post-runaway-no-escalate` failures (even with no salvaged evidence) and register `"thinking_runaway"` in `TerminateReason` / `GUARD_STOP_REASONS`, so `terminal_decision` and runtime `run-completed` report `terminatedBy: "thinking_runaway"` instead of `"max_iterations"`.
