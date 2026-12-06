---
"@reactive-agents/reasoning": patch
---

Tool results are cut to a preview only under context pressure. The per-tier result cap (1200 chars on local and mid, 800 on large, 600 on frontier) used to apply to every older tool result. It now applies only when the projected prompt would not fit the model's context window minus the output reserve. While there is room, older results stay whole, newest first. The same rule holds on every tier. An explicit `toolResultBudgetChars` (or `RA_TOOL_RESULT_BUDGET_CHARS`) still sets a fixed cap.

A preview now says how to get the rest. A cut text result names `recall("<key>", start: <chars shown>, …)` where it used to name `start: 0`. On the native function-calling path, the preview written when the tool returns keeps the stored key and one `recall` call for the remainder (the next line, the next array items, or the whole entry); it used to drop both. `recall` stays callable when a recall pointer is in the prompt. The recall gate had been checking the wrong message role and hid `recall` on every model call.
