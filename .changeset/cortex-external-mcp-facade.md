---
"@reactive-agents/cortex": minor
"@reactive-agents/cli": minor
---

Add opt-in External Cortex MCP Server facade (`POST /mcp`) exposing Cortex Bots, Triggers, Runs, Inbox, and non-secret Settings over shared Effect-TS services with read-only default, explicit write scopes (`--mcp`, `--mcp-scopes read,write`, `CORTEX_MCP_ENABLED`, `CORTEX_MCP_SCOPES`), request-guard protection, and defense-in-depth secret redaction.
