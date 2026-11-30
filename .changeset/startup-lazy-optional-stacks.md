---
"@reactive-agents/runtime": patch
---

Faster cold start: importing `reactive-agents` no longer loads the MCP server stack (`@reactive-agents/mcp-server`, the MCP SDK, zod, jose) or the OpenTelemetry trace SDK behind `@reactive-agents/observe`. They load the first time `agent.serveMCP()` runs or the runtime builds a `.withOpenInference()` agent. For a minimal agent from the built package, time to first event drops from about 505 ms to 371 ms on Bun and 623 ms to 519 ms on Node, and peak RSS drops from about 294 MB to 268 MB on Bun and 286 MB to 248 MB on Node (medians of 5 runs). Behaviour is unchanged. A CI test now pins time to first event and peak RSS.
