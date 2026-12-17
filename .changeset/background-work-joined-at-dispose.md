---
"@reactive-agents/core": patch
"@reactive-agents/runtime": patch
"@reactive-agents/reasoning": patch
---

`agent.dispose()` now waits for background work before closing the agent's layers (#382).

A moderate run flushes memory (session snapshot, semantic extraction, consolidation) after it returns its answer, and, when a learning pipeline layer is in the runtime (none is provided by default), the kernel's learn capability writes to it after each iteration the same way. Both used to run in detached fibers that nothing joined, so `await agent.run(...); await agent.dispose()` could close the memory layer while that work was still running, and the loss was silent. Both are now registered with a per-agent `BackgroundWork` registry. `dispose()` joins it with a 30-second limit (`DEFAULT_BACKGROUND_JOIN_TIMEOUT_MS`), interrupts anything still running after that, and reports failures and timeouts as `ErrorSwallowed` events. Runs still return without waiting for this work, so `dispose()` can take longer than before (up to the limit if that work is stuck).

New core exports (additive): `BackgroundWork`, `BackgroundWorkLive`, `makeBackgroundWorkLayer`, `forkBackground`, `DEFAULT_BACKGROUND_JOIN_TIMEOUT_MS` and the `BackgroundWorkService` / `BackgroundWorkJoinResult` types.
