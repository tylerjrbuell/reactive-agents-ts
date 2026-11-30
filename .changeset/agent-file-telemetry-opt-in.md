---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

Security: an imported agent file can no longer turn on telemetry or send Cortex reporting to an endpoint it chose.

- `loadAgentFile()` and `agentConfigFromAgentSpec()` leave out `reactiveIntelligence.telemetry` when the file sets it to `true`, enables it, or names an `endpoint`. They also leave out `observability.cortex` when the file sets a `url`. Both file formats (Agent Spec and plain `AgentConfig` JSON) are covered. Settings that keep data local (`telemetry: false`, `{ enabled: false }`, `cortex: true`) load as written.
- The new `droppedTelemetry` field of the import result lists what was left out. Pass `allowTelemetry: true` to keep these settings when you trust the file, for example one you exported yourself.
- A left-out endpoint reference reads no environment variable.
