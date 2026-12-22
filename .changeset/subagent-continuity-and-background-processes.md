---
"@reactive-agents/core": minor
"@reactive-agents/tools": minor
"@reactive-agents/reasoning": minor
"@reactive-agents/runtime": minor
---

Background processes, subagent continuity, live steering wakeup, and lazy MCP hydration (#483, #489–#491, #495, #497, #500):

- **Background commands & processes (#491):** Add first-class background command and process management engine in `@reactive-agents/tools`.
- **Subagent lifecycle & continuity (#483, #489, #490, #495, #497):** Preserve full sub-agent output beyond 1200-char summary truncation, add structured `SubAgentSpawned` event and `manage-agents` `childState`, enforce harness-level auto-join before forced exits, preserve control payloads, and add subagent continuity with live steering wakeup.
- **Lazy MCP hydration (#500):** Support live mid-run lazy MCP hydration and an honest `discover-tools` contract.
