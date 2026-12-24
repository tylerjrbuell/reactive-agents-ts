---
"@reactive-agents/cortex": patch
---

Cortex QA R3 polish: `load_mcp_server` re-hydrates a server marked loaded that has no attached tools and an empty tool cache, instead of answering `alreadyLoaded` with 0 tools; delegation plan child runs (`POST /api/autonomics/:id/delegate-plan`) now store their events through ingest under their own run id; a desk run's `scratch/<runId>` directory is removed when the run ends (success, failure or a build that never starts), never an explicit workspace; the `sequential` -> `router` pattern normalization is documented.
