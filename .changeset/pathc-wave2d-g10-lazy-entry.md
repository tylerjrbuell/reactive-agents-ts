---
"reactive-agents": patch
---

Add additive `reactive-agents/lazy` subpath exporting `loadReactiveAgents()`. Importing it loads none of reasoning, tools, llm-provider or memory; the full facade loads on the first call. Existing exports unchanged.
