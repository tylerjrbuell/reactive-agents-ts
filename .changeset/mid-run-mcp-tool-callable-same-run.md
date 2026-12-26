---
"@reactive-agents/reasoning": patch
---

A tool of an MCP server loaded mid-run with `load_mcp_server` is now callable in the same run. Before, the call failed with `Tool call used unavailable name(s)` because the kernel resolved it against the tool catalog frozen at pass start. The allow-list, deny-list and approval gate still decide what may run.
