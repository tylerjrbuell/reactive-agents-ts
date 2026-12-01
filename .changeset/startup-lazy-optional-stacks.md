---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

Faster cold start: importing `reactive-agents` no longer loads the OpenTelemetry trace SDK behind `@reactive-agents/observe`; it loads when the runtime builds a `.withOpenInference()` agent. The new MCP server stack (`@reactive-agents/mcp-server`, the MCP SDK, zod, jose) also loads only the first time `agent.serveMCP()` runs, so agents that never serve MCP do not pay for it. Behaviour is unchanged. A CI test now pins time to first event and peak RSS.
