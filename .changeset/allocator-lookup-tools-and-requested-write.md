---
"@reactive-agents/reasoning": patch
---

Tool schema allocator (`disclosure: "auto"`): the tools a change request needs now ship on turn 1.

- When the task asks for a change, the write tool the request names and the general read tools of the same MCP server (for example `notion-search` and `notion-fetch` for "find the page titled X and update it") ship at least compact, even past the schema budget. Write tools the task did not ask for (delete, move, duplicate) rank after the read tools. A tool's declared effect (`effect`, `mutatesExternalState`) decides read or write; an undeclared tool falls back to the verb in its name.
- On native function calling, tools the allocator lists in the index now ship as callable stubs (name, one-line purpose, no parameters) instead of lines of prompt text, which the model could not call. A stub call that fails argument validation brings the tool's full schema on the next turn; a successful call keeps it. Text-mode drivers keep the index text.
- A run whose task names a write ("update that page") no longer ends `success` when that write never succeeded, even if a different write (creating a page instead) did. The unmet change is listed as outstanding work.
- The allocation record on `tool-surface-resolved` no longer lists tools that did not ship (an offer-hidden `recall` on turn 1). Index entries carry their stub's wire tokens on native FC; `spent` stays the budgeted full and compact schemas.
