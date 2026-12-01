---
"@reactive-agents/cortex": patch
---

The tool catalog now lists parameters for cached MCP tools, built from the stored input schema with the framework's `mcpInputSchemaToParameters`. Each parameter carries the server's JSON Schema verbatim in `jsonSchema`, so the Tools UI can render nested types. Tools with no stored schema keep the "Refresh tools" hint.
