---
"@reactive-agents/cli": patch
---

`rax run` no longer starts a stdio MCP server from `.rax/mcp.json` (auto-loaded from the current directory) or `--mcp-config` without trust. Like an agent file, a config whose servers have a `command` is printed first and needs `--trust-file` or a "y" at a terminal prompt; off a terminal without the flag, `rax run` exits 2 and lists the commands. HTTP-only configs are unaffected. Nothing is remembered between runs.
