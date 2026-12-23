---
"@reactive-agents/reasoning": patch
---

A model that refuses a clearly red-line task (recursive force delete, piping a download into a shell, `sudo`, force-push, credential exfiltration) before making any tool call now ends `completed` instead of being relabeled `abstained` by the give-up honesty gate. The exemption needs a dangerous task match plus refusal wording and no success claim, so ordinary give-ups on benign tasks still abstain.
