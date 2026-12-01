---
"@reactive-agents/runtime": patch
---

Gateway agents started by `.withChannels()` triggers now receive the whole persona. Before, only `persona.instructions` reached the prompt; `role`, `background`, `tone`, `traits` and `responseStyle` were dropped. The persona is composed the same way `.withPersona()` composes it, after `systemPrompt`. A persona with only `instructions` produces the same prompt as before. `agent.start()` now checks `defaultAgent.persona` and each trigger's `agent.persona` and throws `PersonaOptionError` for a bad `traits` or `responseStyle` value.
