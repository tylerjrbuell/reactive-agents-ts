---
"reactive-agents": patch
---

Reliability evidence and hygiene fixes.

- A per-model reliability matrix (#316, #350, #360): docs page `guides/model-reliability-matrix`. Measured: `qwen3:4b`, `qwen3:14b`, `gemma4:e4b`, `cogito:8b` and `claude-haiku-5-5`. `claude-sonnet-4-6` and `gpt-4o-mini` are not measured, and the page says so. The `claude-haiku-5-5` row ran with `--context-tier frontier`, disclosed on the page. Three runs per cell on six small deterministic tasks is not a reliability guarantee.
- Child-failure stream invariants are pinned by tests, and `runStream` options match `run` (#314, #337; see `cli-run-config-parity.md`).
- The `iterateUntil` prototype is removed (#321, #333). It was internal and never exported; Reflexion keeps its inline loop.
- Builder wither batch 2 (#213, #334): the last four silent withers (`withA2A`, `withCircuitBreaker`, `withGrounding`, `withStallPolicy`) now have red-on-cut behavioural tests. Batches 3 and 4 remain.
- Contributor-facing: a warden-coverage gate fails PRs whose owned files lack a warden row (#353).
