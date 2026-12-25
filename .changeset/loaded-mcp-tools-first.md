---
"@reactive-agents/reasoning": patch
---

Under disclosure `auto`, a tool of an MCP server loaded during the run is now on the model's tool list on the next model call.

The tools array has a budget (4,000 tokens by default), and pinned tools ship whatever it says. When they already used all of it, no other tool could fit, so a tool loaded with `load_mcp_server` was left off the list. Tools of MCP servers that the run loaded or you attached now get up to 1,500 tokens even when the pinned tools fill the budget, and the loaded server's tools go first. A run without MCP tools sends the same tools array as before. Tools that are only discoverable do not qualify, and runs with `stableToolList` are unchanged.
