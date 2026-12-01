---
"@reactive-agents/reasoning": patch
---

History compaction now sizes the message thread against the tool schemas as they ship on the wire, the same unit the tool schema budget uses. It used to subtract the internal tool-schema JSON, which runs 6.5-8.6x larger. With many MCP tools visible (40 Notion tools at a 32K window), the history limit fell to its 2,000-character floor and older turns were dropped early. Now the thread keeps about 58K characters in that setup.
