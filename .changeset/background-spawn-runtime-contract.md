---
"@reactive-agents/runtime": patch
---

Background spawn results now carry a `next` step telling the model to call `manage-agents` with action `await` before it answers. `spawn-agents` honours a top-level `background: true` as the default for tasks that set no `background` of their own (a task's own value, including `false`, wins). A `spawn-agents` batch where every child failed or was refused now fails the tool call, with each child's reason in the error message, instead of reporting success.
