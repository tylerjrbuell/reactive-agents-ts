---
"@reactive-agents/cortex": patch
---

Cortex chat history, session totals and the sidebar now read from the append-only One Log (`session_entries` + `session_heads`) instead of the legacy `cortex_chat_turns` table. Set `CORTEX_ONE_LOG_READS=0` to read the legacy tables again (instant rollback); dual-write stays active in both modes. Marking a chat read appends a `read_marker` and clears its unread count. The first start on a non-empty database writes a one-time `<db>.pre-onelog-<timestamp>.bak` copy.
