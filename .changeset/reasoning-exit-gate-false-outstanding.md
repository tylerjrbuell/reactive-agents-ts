---
"@reactive-agents/reasoning": patch
---

The exit gate no longer reports a requested change done on the strength of a write to a different object. A write of the same verb group does not close the request: "create the database" is not made by a page create, and "add a comment to issue 12" is not made by creating an issue (only the write tool for the thing asked for, the comment, closes it). The harness's own evidence-expansion observation is tagged as harness-authored, so it never shows up as an unfinished tool call. A failed write tool is now only offered alternates that make the same kind of change (a failed create is never offered a delete), and two write tools with no recognizable verb group never count as substitutes. The rule that stops demanding an owed tool after two failed attempts with different arguments is opt-in (adaptive harness only) and applies only when the answer says plainly the action was not done.
