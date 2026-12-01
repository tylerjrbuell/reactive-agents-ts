---
"@reactive-agents/cortex": patch
---

Chat titles no longer show raw JSON. When the model writes a chat title as a JSON object (`{"title": "..."}`), bare or in a code fence, Cortex stores the title text. JSON with no string `title` or `name` keeps the provisional title.
