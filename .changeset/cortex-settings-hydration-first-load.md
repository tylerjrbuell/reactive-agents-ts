---
"@reactive-agents/cortex": patch
---

Cortex now opens Lab, the first chat and new-chat forms on your saved default provider and model.

A hard load of `/lab` or `/chat` read Settings before the saved defaults arrived from the server, so the Builder showed Anthropic and a first chat started on the wrong model even when Settings said Ollama. Every place that seeds a default now waits for the first hydration (one shared `settings.ready()`), including the Ollama endpoint used to list models.
