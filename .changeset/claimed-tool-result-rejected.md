---
"@reactive-agents/reasoning": patch
---

An answer that claims a tool ran or returned a result, when no successful call to it exists in the run, is no longer accepted as success.

A model call to a tool of a server loaded with `load_mcp_server` used to fail with `Tool call used unavailable name(s)`, because the kernel resolved the call against the tool catalog frozen at pass start. The kernel now refreshes the run's catalog at the start of every pass (one seam, `loop/live-catalog-seam.ts`), so the call resolver, the refusal checks and the exit gate all see the live tools. The think surface also admits the tools of a server loaded this run to the set the tool-schema allocator budgets (full, compact or index), so a large server cannot blow the tools array. Permission is unchanged: the allow-list, deny-list and approval gate still decide what may run.
