---
"@reactive-agents/cli": patch
---

`rax serve --help` no longer says MCP OAuth is not built. It now says `rax serve` has no OAuth flags, and that remote access uses `RA_MCP_TOKEN` behind a TLS-terminating proxy or OAuth resource-server mode from code via `agent.serveMCP({ oauth })`.
