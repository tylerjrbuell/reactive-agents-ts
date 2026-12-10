---
"@reactive-agents/cortex": patch
---

`dev-stack start` now waits (bounded, 3s) until the spawned child has exec'd before returning. Before, a `stop` issued right after `start` could read the parent's command line, judge the live child "not ours", remove its pid file and leave it running.
