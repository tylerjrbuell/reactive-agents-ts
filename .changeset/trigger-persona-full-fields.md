---
"@reactive-agents/channels": minor
---

`TriggerAgentConfig.persona` now has the same shape as the runtime's `AgentPersona`. It is exported as `TriggerPersona` and adds two optional fields: `traits` (a string array) and `responseStyle` (`"prose"`, `"bullet-points"` or `"structured"`, exported as `TriggerPersonaResponseStyle`). The change is additive: existing trigger configs, including ones that set only `instructions`, still type-check.
