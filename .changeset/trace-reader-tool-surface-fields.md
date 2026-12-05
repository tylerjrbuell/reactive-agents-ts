---
"@reactive-agents/trace": patch
"@reactive-agents/diagnose": patch
---

The trace reader carries `toolIndex` and `toolSurfaceChange` on `llm-exchange` events (old traces still load). `cachedShareByToolSurfaceChange` splits cached input share by what changed the wire tools array, and `rax-diagnose attribute --all` prints that split. Known limits: trigger `allocator` is never emitted (reads `unknown`); `discover-tools` can be misattributed when a previously discovered tool is re-added.
