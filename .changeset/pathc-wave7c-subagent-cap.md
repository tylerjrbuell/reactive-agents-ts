---
"@reactive-agents/runtime": patch
---

Harden dynamic sub-agent spawning and lifecycle in `@reactive-agents/runtime`:

- **Same-name spawn deduplication:** Normalize sub-agent names (`trim().toLowerCase()`) in `spawn-agent` and `spawn-agents` to reject active or settled (`completed`, `partial`, `failed`) duplicates and within-batch duplicates with actionable `manage-agents` (`wait`/`steer` or `continue`/`result`) repair messages naming the exact `agentId` (with optional `allowDuplicateName` opt-in).
- **Tier-aware concurrent background cap & upfront tool-subset validation:** Add optional `maxConcurrentBackground` to `.withDynamicSubAgents()` (defaulting to `2` on `local` tier / Ollama and `6` on non-local tiers) and fail fast before spawning when an explicit `tools` subset contains unknown or disallowed tools outside the parent's monotonic allowed set.
- **Clean parent-exit teardown:** Abort live child `RunController`s synchronously and close the background lifetime scope with bounded, non-throwing cleanup when a parent run completes, fails, stops, or aborts.
