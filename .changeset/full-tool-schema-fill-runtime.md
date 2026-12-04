---
"@reactive-agents/runtime": patch
---

`withHarness({ fullToolSchemaFill: 'adaptive' })` is accepted by the harness config schema, round-trips through `toConfig` and `fromConfig`, and is recorded in the run-started config mechanisms (`false` by default). The switch is opt-in: the tool-schema allocator upgrades compact tools to full while schema budget remains, so MCP tool and parameter descriptions reach the model.
