---
"@reactive-agents/reasoning": patch
---

Plan posture accepts the plan at every exit, and argument-rejection hints say where a misplaced key belongs.

- **The completion-gap check no longer refuses a plan.** In plan posture, a task that names a tool family (for example "create a Notion page") no longer has its presented plan refused with "Task mentions notion but no notion/* tool was called". Plan posture withholds those tools, and the plan is the deliverable. This applies both to an answer turn and to the `final-answer` tool. The check now emits a `completion-gap` guard event: `redirect` when it refuses an exit, and `warn` with `cause: "plan-posture"` when plan posture skipped it.
- **Misplaced keys are named.** When a tool rejects a call with `Unrecognized key: "k"` at some path, the recovery hint now names the schema level that declares `k`. For example: `creation_mode belongs at the top level (not at pages.0).` The level is read from the tool's own schema, so this works for any tool.
- **One example value at the failing path.** When the subschema at the path the error names is a primitive, an enum, or a union with a primitive branch, the hint adds one example value. For example: `Example: "properties": {"title": "<string>"}`.
