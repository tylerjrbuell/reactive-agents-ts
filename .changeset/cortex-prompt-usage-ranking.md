---
"@reactive-agents/cortex": patch
---

Saved prompts now rank by use. Picking a prompt (the prompt button, the chat `/prompt` command, Lab and Beacon) counts a use on the server (`use_count`, `last_used_at`, `POST /api/prompts/:id/use`), and the picker and `/prompt` list recently and often used prompts first, still after the field's preferred types. The Prompts library shows "Used N times, last used ..." on each prompt and has a sort choice (Recent, Most used, Newest). Existing prompts start at 0 uses; editing a prompt never resets its counters.
