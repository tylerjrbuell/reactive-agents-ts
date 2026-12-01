---
"@reactive-agents/llm-provider": patch
---

Provider log facts that run outside a caller's Effect runtime no longer print on stdout. The `tool-schema-repaired` warning (emitted once per tool when a tool's input schema is repaired) and the Ollama streaming path's `content-part-degraded` warning now render as the same logfmt line on stderr. Before, Effect's default logger wrote them through `console.log`, which broke piped output and stdio protocols such as MCP stdio serve.
