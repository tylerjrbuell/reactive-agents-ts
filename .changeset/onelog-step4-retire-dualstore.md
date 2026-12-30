---
"@reactive-agents/core": minor
"@reactive-agents/cortex": minor
---

Path C One Log (G8) Step 4 (final): persist `toolsUsed`, full `StoredTurnTrace` metadata, and compaction boundary metadata directly on `session_entries`; retire all writes and runtime fallback reads against `cortex_chat_turns` (keeping the table read-only for legacy `one-log-backfill` upgrades); remove `resyncFromTurns`, `ensureSeededFromTurns`, `one-log-parity.ts`, and `CORTEX_ONE_LOG_READS`; and collapse the 4-namespace subagent ID alias registry in favor of direct canonical worker matching.
