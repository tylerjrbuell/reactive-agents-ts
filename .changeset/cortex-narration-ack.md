---
"@reactive-agents/cortex": patch
---

Channel Hub: new Telegram routes now acknowledge slow turns with the framework's `narration` source (typing indicator plus the agent's own first line before it uses tools, one "Still working on it…" after 20s) instead of an extra model call. The route editor offers all three sources (narration, canned text, model-written) with a hint per choice, stored routes keep their source, and the activity feed shows the source and, where known, the text of each acknowledgement.
