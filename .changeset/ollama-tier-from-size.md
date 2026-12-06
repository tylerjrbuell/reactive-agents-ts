---
"@reactive-agents/llm-provider": patch
---

Ollama models probed through `/api/show` now get their tier from their measured parameter size. A model with 7B or more parameters is `"mid"` tier; a smaller model, or one whose size Ollama does not report, stays `"local"`. The tier picks the context profile the agent runs with, so a large local model (for example a 56B model) now runs with the `mid` profile instead of the small-model `local` profile. Capability rows cached by older probes are probed again. Models listed in the built-in static table are not probed and keep their listed tier.
