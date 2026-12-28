---
"@reactive-agents/core": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/reactive-intelligence": patch
"@reactive-agents/runtime": patch
"@reactive-agents/llm-provider": patch
"@reactive-agents/memory": patch
"@reactive-agents/replay": patch
"@reactive-agents/diagnose": patch
"@reactive-agents/cortex": patch
---

Catalyst 2.0 Wave A-2: lossless MCP wire schemas, `load_mcp_server` enum/fuzzy matching/90s timeout, dead-seam & deprecated shim cleanup, and `#614` `REACTIVE_AGENTS_HOME` isolation.

- **Lossless MCP wire schemas**: removed lossy `COMPACT_WIRE_PROFILE` description stripping, `INDEX_STUB_WIRE_PROFILE`, `VALUE_CONSTRAINT_RE`, and the `empty-args-batch.ts` refusal deadlock so loaded MCP tools keep full `$ref`/nested parameter descriptions and `{}` calls return crisp validation `ToolResult`s.
- **`load_mcp_server` improvements**: exposes enabled MCP server names as parameter `enum`, adds deterministic 4-tier case/slug fuzzy matching (e.g., `airbnb-mcp`/`Airbnb` → `airbnb`), and raises the tool timeout from 30s to 90s.
- **Dead-seam & `@deprecated` shim cuts**: removed the unused `RecallService` seam and `refEscalation` mid-history KV-cache rewrite; extracted live answer-only helpers into `answer-only-facts.ts` and retired `wrapUpReserve`, `planRecon`, and `leanFinalTurn`.
- **Env isolation (`#614`)**: exported call-time `resolveReactiveAgentsHome(env?)` from `@reactive-agents/core` and migrated hardcoded `~/.reactive-agents` / module-load `homedir()` call sites across `reactive-intelligence`, `llm-provider`, `memory`, `runtime`, `replay`, and `diagnose`.
