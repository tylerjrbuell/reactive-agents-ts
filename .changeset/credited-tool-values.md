---
"@reactive-agents/reasoning": patch
---

An answer that credits a value to a tool that never ran successfully ("the stamp returned by X is ...", or a call transcript written as text) no longer ends as a success when no tool result, user message or earlier context holds that value.
