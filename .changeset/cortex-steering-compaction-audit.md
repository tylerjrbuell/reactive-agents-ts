---
"@reactive-agents/cortex": patch
---

Improve Cortex chat steering queue UX, inline compaction animation, and trace accuracy:

- Render queued mid-run chat messages in a dedicated card above the to-do dock (defaulting to automatic pickup on the next available turn) with an explicit **Steer** button on each steerable message for immediate mid-run injection at the next iteration boundary, plus per-item removal and multi-message support.
- Render an inline context compaction indicator (`compacting` -> `done`) directly ahead of the last message's loading state for both in-turn compaction (`compaction-marker` ledger events) and manual `/compact`.
- Stop counting harness-replaced tool calls (`replaced` on `tool-call-end` / `ToolCallCompleted`) as tool failures across trace facts, tool usage rollups, harness failure streaks, timeline rows, event previews, and LLM call inspection; guard stale session-switch fetches in `chatStore`; and avoid eager Svelte barrel imports in `toast-store.ts`.
