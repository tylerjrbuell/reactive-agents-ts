---
"@reactive-agents/trace": minor
"@reactive-agents/diagnose": minor
---

`rax-diagnose cause` names a new cause, `ungrounded-success`, and `rax-diagnose attribute` names a new reason, `harness:ungrounded-success`. The cause covers a run that reported `success` while its tool results show the requested change was never made. Sub-causes: `no-action` (the task asked for a change and no action tool ran) and `action-failed` (every action call failed or was refused). The evidence names the task's change request and counts the succeeded, failed, refused and non-action calls. The verdict comes from `judgeActionGrounding` in `@reactive-agents/core`, the same judge the opt-in runtime gate (`actionGrounding`) uses. Only successful runs are relabelled; a passing grader verdict cancels the label. In the 2026-11-30 coding-agent spike, these runs were 16 of the 23 graded failures that reported success; diagnose read all 23 as `cause=none` or `success-with-warning`.
