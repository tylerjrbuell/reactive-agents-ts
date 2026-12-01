---
"@reactive-agents/runtime": minor
---

`.withTools()` exposes the tool schema allocator. `disclosure: "auto"` is the new default on every tier: tools the run needs ship with their full schema, relevant tools ship compact while the budget lasts, and the rest are listed by name in a short index. `schemaBudget` sets that budget in tokens of the tools array per turn (default 4,000; an integer of at least 500, else `ToolsOptionError`). `focusedTools` always ship full. `disclosure: "all"` ships every tool at full schema and ignores the budget; `"discover"` keeps the `discover-tools` flow.

Behavior change: frontier and large tiers no longer default to `"discover"`, and mid tier no longer defaults to the internal hybrid mode; `discover-tools` is registered only under `disclosure: "discover"`. `disclosure: "index"` still works as a deprecated alias of `"auto"` (one notice per process; saved configs load as `"auto"`). `run-started.config.disclosure` now records `{ mode, source, schemaBudget }`, and the default's source is `"default"` instead of `"tier"`. `toConfig()`, `fromConfig()` and `agentConfigToSource()` carry `schemaBudget`, and `contextProfile.toolSchemaBudget` sets a budget below `.withTools`.
