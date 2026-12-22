---
"@reactive-agents/reasoning": patch
---

Fix: an MCP tool that connects mid-run is no longer refused with "Tool X is not available in this run". One `liveToolCatalog` accessor now feeds discover-tools, the think surface, `availableToolGuard` and the tool-name healer, so all four see the live MCP tool list instead of the schemas frozen when the pass started.
