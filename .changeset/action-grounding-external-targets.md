---
"@reactive-agents/core": minor
---

Action grounding now covers non-file targets. `judgeActionGrounding`, `tallyActionCalls` and `requestedChange` accept an optional `mutatingTools` list (the run's tools that can change the world). When it is present, only listed tools count as actions, so a successful read such as a price lookup can no longer ground a run whose page creation failed. Requests aimed at a page, issue, message or channel also count ("create a report in a new page", "open an issue", "send the message"). Without the list, verdicts are unchanged. Answer-text requests ("write a summary of X") stay non-requests either way.
