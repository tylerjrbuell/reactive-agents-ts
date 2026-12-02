---
"@reactive-agents/runtime": patch
---

Memory now knows the agent's own names. Every memory layer the runtime builds receives `selfNames`: the `.withName()` display name and `persona.name` (sub-agents pass their given name and persona name). The capability-claim filter therefore treats "Jarvis has no file access" as the agent speaking about itself. Recall withholds the claim, and `MemoryCapabilityClaimsFiltered` records it. Before this, a named agent kept storing false third-person claims about its own tools, and those claims shaped later runs. New `personaName` field on `RuntimeOptions` and `LightRuntimeOptions`; the builder fills it from `.withPersona()`.
