---
"@reactive-agents/reasoning": patch
---

A request like "add bonk to the report and database" no longer makes the harness demand and pin a tool that creates a database. Words after "to", "into", "in", "on" or "under" name where the change lands, not the thing being made. When no tool name matches the thing being made, the requested write is the tool of the same kind of change whose parameters target that place (for example a page create with a `parent.database_id` key). A tool that would create the destination itself never qualifies, unless the destination is new ("save the summary in a new page" still names the page create). The exit gate and the tool list read this one rule, so the run is shown the write it must make and closes when that write succeeds. The exit gate's unfinished-work note says "a different write tool succeeded" only when a write tool actually ran, not after reads or tools with no known effect.
