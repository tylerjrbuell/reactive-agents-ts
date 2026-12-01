---
"@reactive-agents/cli": minor
---

**Breaking (scripts):** `rax run` no longer starts a stdio MCP server from `.rax/mcp.json` (auto-loaded from the current directory) or `--mcp-config` without trust. Off a terminal, such a run now exits 2 and lists the commands. Migration: add `--trust-file` to CI jobs and scripts that rely on stdio servers from these configs.

Like an agent file, a config whose servers have a `command` is printed first and needs `--trust-file` or a "y" at a terminal prompt. HTTP-only configs are unaffected. Nothing is remembered between runs.
