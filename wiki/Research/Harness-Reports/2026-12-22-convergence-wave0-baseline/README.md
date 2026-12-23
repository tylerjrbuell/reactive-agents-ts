---
type: research
status: draft
created: 2026-12-22
tags: [convergence, wave-0, baseline, index]
---

# Convergence Wave 0 baseline (2026-12-22)

| file | what it is |
|---|---|
| `report.md` | Findings: wire probe per arm (stable or churn), trace-mining table, corpus pointer, caveats |
| `power-and-paired-replay-note.md` | Sample sizes for +3pp, the matched-seed McNemar design, the non-inferiority leg for removals (margin provenance unconfirmed) |
| `probe-combined.json` / `probe-combined.md` | Raw wire probe: 3 SDK arms plus 4 Cortex arms, three iterations each |
| `trace-mining.json` / `trace-mining.md` | Raw trace mining: 6,056 traces, ranked chrome-firing table |

Code: `packages/benchmarks/src/convergence-wave0-probe.ts`, `packages/benchmarks/src/convergence-wave0-trace-mining.ts`, `apps/cortex/server/tests/convergence-wave0-probe.test.ts`.
Shell corpus (tools-warden, labels unaudited): `packages/tools/tests/fixtures/shell-benign-corpus.jsonl`.
