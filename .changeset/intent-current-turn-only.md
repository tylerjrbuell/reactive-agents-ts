---
"@reactive-agents/reasoning": patch
---

Output-format and task-intent detection now read only the current user turn. A chat turn after a history that mentions "in JSON" is no longer forced into a JSON answer.
