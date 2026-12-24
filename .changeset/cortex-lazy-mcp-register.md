---
"@reactive-agents/cortex": patch
---

Cortex chat sessions register enabled MCP servers with the framework lazy hydrator (`ToolService.registerLazyMCPServer`), so a cold `<server>/<tool>` call connects in one hop without a prior `load_mcp_server` call. Servers connected this way are disconnected when the session ends.
