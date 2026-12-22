---
"@reactive-agents/reasoning": patch
---

The system prompt's "call `activate-skill` to load one" header now renders only while at least one activatable skill is not already loaded (Item 244).

When every skill is pinned or auto-activated, the prompt shows the plain skills heading instead, so the model is not told to load skills it already has.
