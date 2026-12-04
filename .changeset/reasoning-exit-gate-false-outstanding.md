---
"@reactive-agents/reasoning": patch
---

The exit gate no longer denies a correct answer for work that is already done. A requested change ("add it to the database") now closes when a write tool of the same verb group has succeeded, not only the one tool its object word names; a write of a different group (update, delete) still does not close it. The harness's own evidence-expansion observation is tagged as harness-authored, so it never shows up as an unfinished tool call. A failed write tool is now only offered alternates that make the same kind of change (a failed create is never offered a delete). When an owed tool has failed twice with different arguments, the gate stops demanding it and accepts an answer that says plainly it was not done.
