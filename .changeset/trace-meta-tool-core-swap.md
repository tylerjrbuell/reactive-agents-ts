---
"@reactive-agents/trace": patch
---

Failure attribution and cause analysis now read the harness meta tool set from `@reactive-agents/core` instead of three private copies. Meta calls such as `todo` and `checkpoint` are no longer counted as real work by `rax-diagnose` run analysis, and the dead name `get-skill-section` is gone.
