---
"@reactive-agents/runtime": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/memory": patch
"@reactive-agents/cortex": patch
---

Fix sub-agent Effect fiber context isolation, double-hop `ToolPolicyGate` restoration, failed-child continuation truth, single-object Tier 2 memory JSON extraction, and Bot Home worker pill deduplication:

- **Fiber context isolation (`@reactive-agents/runtime`):** `createLightRuntime` now provides isolated empty `ToolService` and `ToolResultCache` layers when `enableTools === false`, preventing nested sub-agents from inheriting parent MCP tools or `spawn-agent` through `Layer.empty`.
- **Double-hop `ToolPolicyGate` restoration (`@reactive-agents/runtime`):** `proxyHandler` captures and restores the parent's ambient `ToolPolicyGate` when invoking the parent's `ToolService`, eliminating false `effect:unknown` denials on admitted `readOnlyHint: true` MCP tools while keeping destructive and unannotated tools fail-closed.
- **Failed-child continuation truth (`@reactive-agents/reasoning`, `@reactive-agents/runtime`):** Continuing a failed child that executes 0 succeeded new domain tools or outputs explicit unrecovered failure prose now settles `run-completed` as `status: "failure"` (`success: false`) and `manage-agents continue` as `status: "failed"`.
- **Single-object JSON unwrap (`@reactive-agents/memory`):** `MemoryExtractorTier2Live` now unwraps a single valid fact object `{ content, importance?, tags? }` as a 1-element array instead of falling back to Tier 1 heuristics.
- **Bot Home worker pill deduplication (`@reactive-agents/cortex`):** Deduplicated the simultaneous top-header and composer `Waiting on N workers` pills into one canonical toggle pill with consistent status dot color and clean composer clearance at `1280×720` and `1440×900`.
