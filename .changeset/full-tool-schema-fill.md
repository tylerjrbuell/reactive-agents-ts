---
"@reactive-agents/reasoning": patch
---

New opt-in harness switch `fullToolSchemaFill` (`false` | `"adaptive"`, env `RA_FULL_TOOL_SCHEMA_FILL=adaptive`), off by default. With it on, the tool schema allocator spends the schema budget the compact fill left unused by shipping ranked tools in full (not on the `local` tier), so an MCP tool's description and parameter prose reach the model instead of an empty description and bare types. The budget is never exceeded and the compact profile is unchanged. Pending a lift-bar run before it can become a default.
