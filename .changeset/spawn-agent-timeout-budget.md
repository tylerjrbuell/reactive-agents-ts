---
"@reactive-agents/tools": patch
---

Blocking `spawn-agent` and `spawn-agents` calls no longer time out at a fixed 120 s / 300 s that killed healthy children mid-run (a child with `maxIterations` 8 on a local model takes 60-200 s, and the parent then re-spawned duplicates). Defaults are now 10 min and 15 min (`DEFAULT_SPAWN_AGENT_TIMEOUT_MS`, `DEFAULT_SPAWN_AGENTS_TIMEOUT_MS`), and `createSpawnAgentTool` / `createSpawnAgentsTool` take an optional `{ timeoutMs }` second argument. A timed-out blocking call interrupts its children. `background: true` spawns are unaffected.
