---
"@reactive-agents/core": minor
"@reactive-agents/reasoning": minor
"@reactive-agents/runtime": minor
"reactive-agents": minor
"@reactive-agents/cortex": minor
---

Add framework-level durable multi-turn `ChatSession` continuation (Item 349) and fix multi-turn fabricated identifier grounding (#611):

- **`@reactive-agents/core`:** Add canonical `SessionEntry` DAG schemas (`turn`, `tool_call`, `tool_result`, `compact_boundary`, `session_snapshot`), `SessionSnapshot`, `SessionCacheTelemetry`, and chain/blob-validation helpers.
- **`@reactive-agents/reasoning`:** Add cache-aware `SessionProjector` enforcing `Tools -> Static System -> Append-Only History (+ cache breakpoint) -> Volatile Turn Tail`, dual-tier compaction (`evaluateSessionCompaction` / `buildCompactBoundaryEntry`), structured multi-turn `KernelMessage` assembly, and `groundedIds` filtering in `claimed-identifiers` (#611).
- **`@reactive-agents/runtime` & `reactive-agents`:** Persist `SessionEntry` DAGs and sticky `SessionSnapshot` state onto the existing C1 `RunStore` (zero second database), add durable `ChatSession` (`send`, `resume`, `fork`, `compact`, `snapshot`, `telemetry`) with single-state-owner mutual exclusion and structured `sessionMessages` pass-through, and propagate `groundedIds` on `ChatMessage` and prompt-cache token counts on `ChatReply`.
- **`@reactive-agents/cortex`:** Bind each Cortex Chat thread 1:1 to a durable `ChatSession` on the existing SQLite store, remove `--- Conversation history ---` flattening in Cortex chat turns and utility prompts, support `fork(fromEntryId)`, blob-free `compact_boundary`, and display sticky `SessionSnapshot` chips in the Chat panel.
