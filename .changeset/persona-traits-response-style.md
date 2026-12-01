---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

`AgentPersona` gains two optional fields: `traits` (a string array) and `responseStyle` (`"prose"`, `"bullet-points"` or `"structured"`). The persona renderer adds `Traits: curious, direct` and `Response style: bullet-points` after the `Tone:` line. Traits are trimmed and empty entries are dropped, and a field that is absent adds no line. Both fields round-trip through `toConfig()`/`fromConfig()`, `agentConfigToSource()` and the Agent Spec export, and a `.withAgentTool()` sub-agent persona passes them through. `.withPersona()` and `.withAgentTool()` throw the new `PersonaOptionError` for a `traits` value that is not a string array or an unknown `responseStyle`, and the message lists the accepted values. The config schema rejects an unknown `responseStyle` on decode.
