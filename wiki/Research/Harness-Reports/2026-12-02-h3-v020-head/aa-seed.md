---
type: harness-report
status: complete
created: 2026-12-02
tags: [h3, seed, a-a, reproducibility, v0.20.0]
---

# A/A seed reproducibility check (bench `--seed`)

**Question:** do two runs of the same arm with the same `--seed` decode the same thing on local Ollama models, so a seeded A/B pairs cell-for-cell on one seed?

**Answer: yes, fully, on this sample.** 12 of 12 pairs had an identical first model completion (text and tool calls), identical solved outcome, identical graded accuracy, identical iteration count and identical billed tokens. Within one arm, run 0 (seed 1000) and run 1 (seed 1001) differed on every (tier, task) group (6 of 6), so the seed is applied per run and is not a constant.

## Setup

- Harness code: commit `49b5f2de6` for every behavior package (`reasoning`, `tools`, `llm-provider`, `runtime`, `core`, `memory`, `benchmarks` unchanged up to the recorded file SHAs `63cbdc77d` (arm A) and `8e00689e3` (arm B); the commits between them touched only `wiki/` and `packages/trace` attribution).
- Command per arm (same cwd, separate `--out` and trace roots):
  `run-h3.ts --tier qwen3:4b,cogito:8b --k 2 --seed 1000 --task h3-exact-value,h3-continuation,rw-3 --cell-timeout-sec 180`
- Results: `aa/aa-A.json`, `aa/aa-B.json`. Compare script: `scripts/aa-compare.ts` (first `llm-exchange` response with `durationMs` removed; the per-run temp workspace path is normalised, though seeded runs already use a seed-named workspace).
- Preflight clean on both arms (no foreign model, no other Ollama client).

## Per pair

| tier | task | run | same first completion | solved A/B | acc A/B | iterations A/B | tokens A/B |
|---|---|---|---|---|---|---|---|
| qwen3:4b | rw-3 | 0 | yes | false/false | 0.83/0.83 | 0/0 | 12948/12948 |
| qwen3:4b | h3-continuation | 0 | yes | true/true | 1/1 | 2/2 | 2352/2352 |
| qwen3:4b | h3-exact-value | 0 | yes | true/true | 1/1 | 2/2 | 3168/3168 |
| cogito:8b | rw-3 | 0 | yes | false/false | 0.67/0.67 | 0/0 | 6544/6544 |
| cogito:8b | h3-continuation | 0 | yes | true/true | 1/1 | 2/2 | 1167/1167 |
| cogito:8b | h3-exact-value | 0 | yes | true/true | 1/1 | 6/6 | 4317/4317 |
| qwen3:4b | rw-3 | 1 | yes | false/false | 0.50/0.50 | 0/0 | 11893/11893 |
| qwen3:4b | h3-continuation | 1 | yes | true/true | 1/1 | 2/2 | 3025/3025 |
| qwen3:4b | h3-exact-value | 1 | yes | true/true | 1/1 | 2/2 | 2944/2944 |
| cogito:8b | rw-3 | 1 | yes | false/false | 0.83/0.83 | 0/0 | 7368/7368 |
| cogito:8b | h3-continuation | 1 | yes | true/true | 1/1 | 2/2 | 1148/1148 |
| cogito:8b | h3-exact-value | 1 | yes | true/true | 1/1 | 3/3 | 1931/1931 |

## What this means for A/B work

- A seeded A/B on these tiers isolates the harness change: any cell that differs between arms differs because of the change (or because of a host fault), not decode noise. One pair with a difference is a real effect on that seed, though a single seed still samples one trajectory per run index; k runs remain k Bernoulli draws for the population claim.
- Limits: 12 pairs, 3 tasks, 2 local tiers, one host, one Ollama build. Long or tool-heavy runs (rw-6, rw-7) were not in the sample; GPU nondeterminism over long contexts is not ruled out. Repeat the check on a frontier provider before relying on it there (cloud APIs may not honour a seed).
- Side note (instrument): the trace records `iterations 0` for rw-3 cells that made several model calls. `run-h3` counts iterations from `tool-surface-resolved` events, which rw-3 runs did not emit. Cosmetic for the verdict (it reads traces), but the cell field is wrong.
