---
"@reactive-agents/tools": minor
"@reactive-agents/runtime": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/cortex": patch
---

`<server>/*` in `allowedTools` now grants that MCP server's tools everywhere, including a server loaded mid-run or connected on its first call.

The reasoning kernel understood the entry, but the runtime compared it as an exact string: it marked the server as restricted and matched none of its tools, so a tool loaded with `load_mcp_server` stayed hidden and was refused. Both now use one matcher, exported from `@reactive-agents/tools` as `matchesAllowedTool`. The allow-list view of `ToolService` also keeps every method of the service it wraps, so `registerLazyMCPServer` works under an allow-list.

Tighter in three places: a tool in `forbiddenTools` is refused even when `allowedTools` names it, a misspelled name cannot reach a tool outside the list, and the first call to a server that is not connected yet runs only the tool it names (differences in separators or case are still accepted).
