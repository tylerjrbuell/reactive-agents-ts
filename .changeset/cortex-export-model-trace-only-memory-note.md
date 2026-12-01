---
"@reactive-agents/cortex": patch
---

Export as code and Export as agent file now fill a missing model with the provider's default (the same one the Builder form picks), so the Saved agents card, the Lab header and the Builder panel emit identical TypeScript with a `.withModel(...)`. `GET /api/runs/:runId` answers 200 with `source: "trace"` for a run that exists only as a framework trace file (and `source: "store"` for a stored run), so opening it no longer logs a 404; unknown ids are still 404. The run view Context tab notes how many memories claiming tool access recall ignored (`MemoryCapabilityClaimsFiltered`).
