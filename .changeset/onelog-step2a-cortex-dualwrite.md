---
"@reactive-agents/cortex": patch
---

One Log Step 2a: Cortex now dual-writes chat turns, rewinds, summary edits, read markers and worker turns to `session_entries` + `session_heads` alongside `cortex_chat_turns`. A one-time idempotent backfill (with an automatic `<db>.bak-<timestamp>` backup) seeds existing sessions, and a temporary parity checker shows 0 mismatches across the five chat flows.
