---
"@reactive-agents/cortex": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/tools": patch
"@reactive-agents/trace": patch
---

Catalyst 2.0 Wave C-2: unify MCP state onto canonical `ToolService` + `LazyMCPHydrator` (remove `allowed-tools-match.ts` step-JSON scraper, remove `currentDiscoveredToolsStore` side-channel in `load_mcp_server`, collapse `resolveConnectedMcpServerNames`), expose per-session scratch workspace through `workspaceRootForChatSession` for consistent `TrustGrant` matching, and unify remaining MCP/Cortex/trace path resolvers onto call-time `resolveReactiveAgentsHome(env)` with `REACTIVE_AGENTS_TRACE_DIR` precedence.
