---
"@reactive-agents/trace": patch
---

`rax-diagnose` labels a plan-posture run as `harness:plan-posture-veto` when the exit gate denied an outstanding item naming a tool the plan posture withheld (it used to read `model:never-engaged`). A plan-posture run denied only for a missing final answer is not labelled a veto.
