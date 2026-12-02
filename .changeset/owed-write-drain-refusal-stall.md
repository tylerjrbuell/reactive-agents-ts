---
"@reactive-agents/reasoning": patch
---

Two harness fixes that held capable models back.

- A run that hits its iteration cap right after the model sent a call the exit gate still owes (the write a requested change names, or an owed call that failed earlier) now runs that call once, with no new model call, instead of dropping it. Before, only calls that wrote a declared file were run this way, so a corrected Notion page create on the last allowed turn was lost and the run failed. The `pending_batch` trace event records `cause: "owed-call"` and the owed tools.
- An iteration whose non-meta tool calls a guard all refused (for example `repetition_guard` or `side_effect_guard`) no longer counts as a model stall. Before, two refused iterations could trip the stall exit, which handed the run off with budget left and the owed write untried. Cached replays of an identical call and tool-gate refusals still count as before, and the guards refuse the same calls as before.
