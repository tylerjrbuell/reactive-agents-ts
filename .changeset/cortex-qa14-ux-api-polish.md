---
"@reactive-agents/cortex": patch
---

Polish Cortex chat/session UX and API defaults (QA R13+R14):
- Inherit `preferences.defaultToolPosture` in `POST /api/chat/sessions` whenever `toolPosture` is omitted, including when `terminalTools: true` is passed.
- Format explicit `${okCount} succeeded` counts in turn summaries (omitting `succeeded` when `0`) and suppress `succeeded` beside uncompleted or paused goal rows.
- Deduplicate raw `FINAL ANSWER:` echoes above the response bubble in `SubAgentSessionSheet`.
- Display a calm `From conversation` grounding badge on Turn-2+ zero-tool follow-ups backed by prior tool-grounded turns or `AgentMessageCard`s, while preserving `Ungrounded` on Turn-1 and ungrounded sessions.
- Strip `[Recovery guidance: ...]` and unwrap `[Tool error: ...]` scaffolding wrappers in `ReceiptChecksPanel` with clean word-boundary truncation.
- Guard rapid `+ New chat` clicks so switching to a fresh thread is deterministic even while initial session hydration is still settling.
- Auto-dismiss session-scoped `Approval needed` toasts when switching away from or deleting a paused session.
