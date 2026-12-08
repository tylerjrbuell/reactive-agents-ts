---
"@reactive-agents/reasoning": patch
---

The kernel reads the meta-tool name sets from `@reactive-agents/core` instead of keeping private copies. The terminal verifier's agent-took-action check now treats `todo` as a meta tool, so a run that only called `todo` no longer counts as having done real work.
