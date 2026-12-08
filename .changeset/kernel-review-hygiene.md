---
"@reactive-agents/reasoning": patch
---

A task or tool result that quotes the harness-status label (`[Harness status; not the user]`) mid-line no longer stops the harness from labelling its own guidance message; only the label on its own line counts. The guidance size recorded for a turn now follows the same fold decision as the request sent. A strict cost ceiling's refusal is documented as sticky: once recorded it ends the run `budget_exceeded`. A free output price no longer loops while lowering a strict call's output budget.
