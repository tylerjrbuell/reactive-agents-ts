---
"@reactive-agents/tools": patch
---

Lazy-load `@modelcontextprotocol/client` and `@modelcontextprotocol/client/stdio` on first MCP connection, transport creation, or OAuth flow instead of eagerly importing the MCP SDK at module load time, reducing `@reactive-agents/tools` and `reactive-agents` cold-start time when no MCP server is configured.
