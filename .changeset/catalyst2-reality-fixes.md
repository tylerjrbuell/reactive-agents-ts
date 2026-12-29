---
"@reactive-agents/reasoning": patch
"@reactive-agents/tools": patch
"@reactive-agents/runtime": patch
"@reactive-agents/trace": patch
---

Catalyst 2.0 reality-suite root-cause fixes:
- Excuse policy-refused file-write and non-explicit tool obligations in the exit gate instead of holding `end_turn` or failing completed deliverables.
- Add bounded case-insensitive substring and safe-regex line matching for `recall({ key, query })` (including spilled disk entries) and surface spilled file paths with explicit anti-fabrication notices in compressed/spilled previews.
- Record truthful `ok: false` (with preserved `reason`/`error`) on `tool-call-end` trace events when structured tool results (such as `manage-agents continue`) return `{ ok: false }`.
- Stamp explicit continuation identity (`isContinuation: true`, `continuedFrom`) on subagent continuation `AgentStarted` / `run-started` trace events.
