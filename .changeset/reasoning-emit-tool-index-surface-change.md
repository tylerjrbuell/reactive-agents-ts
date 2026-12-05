---
"@reactive-agents/reasoning": patch
---

The kernel's `llm-exchange` events now carry `toolIndex` (the tool index text, capped at 16000 characters instead of the 4000-character system-prompt cap) and `toolSurfaceChange` (trigger `discover-tools`, `mcp-load`, `mcp-drop` or `unknown`, plus added and removed tool names) when the wire tools array differs from the previous model call of the run. Trace instrumentation only: no prompt, tool-array or tool-selection change.
