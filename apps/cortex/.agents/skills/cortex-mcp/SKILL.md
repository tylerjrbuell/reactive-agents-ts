---
name: cortex-mcp
description: List saved Cortex MCP servers or curated connector presets (no secrets) and enable, disable, test, or delete servers with user approval.
---

# Cortex MCP

Manage saved MCP servers and browse curated connector presets using these 5 flat tools:

- `list_mcp_servers` — read-only; returns `name`, `enabled`, `connected`, `cachedToolCount`, `transport`, and last check status (**never env/header secrets**)
- `list_connector_presets` — read-only; lists curated MCP connector presets (GitHub, Slack, Linear, Notion, Google, Discord, Playwright, Umami) merged with live status, Docker image refs, required credential key names, and webhook event presets (**never secret values**)
- `set_mcp_server_enabled` — enable or disable a server by `name` and `enabled` (**requires user approval**)
- `test_mcp_server` — probe a saved server by `name` (**requires user approval**)
- `delete_mcp_server` — permanently delete a server by `name` (**requires user approval**)

## Rules

1. Call `list_mcp_servers` or `list_connector_presets` first to confirm exact server `name` or preset status.
2. Never bypass approval for `set_mcp_server_enabled`, `test_mcp_server`, or `delete_mcp_server`.
3. Never ask for or print raw API keys, headers, or env secret values.
