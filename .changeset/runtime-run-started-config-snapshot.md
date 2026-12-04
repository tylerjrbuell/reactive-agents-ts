---
"@reactive-agents/runtime": minor
---

With Cortex reporting on, the `AgentStarted` event sent to Cortex now carries `config.snapshot`: the agent's configuration in the `AgentConfig` JSON shape (the `toConfig()` serializer), so a run reported by another process can be continued in Cortex chat with the agent's real tools, memory, persona, system prompt, guardrails, MCP servers and workspace. MCP secrets and secret-keyed strings read `[redacted:NAME]`. The snapshot is capped at 64 KB (`config.snapshotTruncated: true` marks a clip) and is added only on the Cortex connection, not on the event bus or in trace files.
