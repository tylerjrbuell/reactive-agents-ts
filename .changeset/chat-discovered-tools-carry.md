---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

Tools the model finds with `discover-tools` now carry across chat turns. Each `session()` turn is a new run, and before this change every turn started with an empty discovered set, so the model had to rediscover a tool it had already found. The session now hands each turn's discovered tools to the next turn, keeping the 20 most recent. The engine drops any carried tool the new run may not use (not registered, outside `allowedTools`, or forbidden) before the first model call. A turn with no discovery leaves the next turn's request unchanged.

`run()` and `runStream()` take the same carry directly: `discoveredTools` (names to seed the run with) and `onDiscoveredTools` (called once at run end with the run's discovered names).
