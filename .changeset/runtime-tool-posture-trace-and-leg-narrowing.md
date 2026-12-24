---
"@reactive-agents/runtime": patch
---

`run-started.config.builder.toolPosture` now records the tool posture a run started with (`read-only`, `explicit` or `auto`, from `task.metadata.context.toolPosture`); runs without one are unchanged. A governed fleet delegation leg's `requestedPolicy` can now only narrow its peer contract: `read-only` access stays `read-only`, egress flags combine with AND, `allow` intersects with the contract `allow`, and `deny` lists union. Before, a leg request replaced the contract's access, egress and `allow` wholesale and could widen past it.
