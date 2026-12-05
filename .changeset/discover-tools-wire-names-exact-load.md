---
"@reactive-agents/tools": patch
---

`discover-tools` now resolves sanitized wire names (`server_tool`, the form providers show the model for `server/tool`) to the canonical tool, and always loads in full any tool the query names exactly, even past `schemaBudget`. The budget now bounds only ranked extras.
