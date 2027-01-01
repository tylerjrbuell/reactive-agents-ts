---
"@reactive-agents/reasoning": patch
"@reactive-agents/tools": patch
"@reactive-agents/cortex": patch
---

Fix live-session MCP tool hydration, chat badge scoping, utility title generation, thinking-runaway recovery, and shell pipeline error detection:

- **MCP tool surface & hydration**: Connected and loaded MCP server tools are now admitted into the active tool surface on Turn 0 and after `load_mcp_server` (within schema budget limits), and Cortex `load_mcp_server` re-hydrates when live `ToolService` attachments are missing instead of reporting stale `alreadyLoaded` state.
- **MCP auto-activation & Cortex chat badges**: Removed fuzzy lexical MCP pre-activation so repository slugs (such as `owner/reactive-agents-ts`) no longer auto-connect unrelated MCP servers; Cortex chat badges now strictly reflect MCP servers pinned or hydrated for the active chat session.
- **Lightweight chat title generation**: Cortex chat title generation now uses direct `LLMService.complete()` with `thinking: false` and `maxTokens: 64`, preventing reasoning-token blowups on local models.
- **Thinking-runaway recovery**: Meta and discovery-only tool calls (`load_mcp_server`, `discover-tools`, `activate-skill`, `recall`, `brief`, `find`, `todo`) no longer suppress `toolChoice: "required"` on thinking-runaway recovery retries when no domain tool has succeeded yet.
- **Shell pipeline error detection**: `shell-execute` now marks empty-stdout, stderr-only CLI flag/subcommand/usage failures in pipelines that exit `0` (such as `gh ... --limit 25 | jq ...`) as failed (`success: false`) while preserving benign exit-1 commands and non-empty stdout warnings.
