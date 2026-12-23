---
type: harness-report
status: complete
created: 2026-12-23
tags: [h3, thin-harness, wave-4-1, item-315, ablation, ollama, underpowered]
---

# Wave 4.1 (Item 315): `thinHarness()` vs default re-gate

**Verdict (`rax eval gate`): `UNDERPOWERED`** (`PARTIAL`, 2 local Ollama tiers, `$0.00` spend, base SHA `5c07ff00b`).

Keep `thinHarness()` opt-in and keep the default harness switches enabled. On the two local Ollama tiers tested, `ra-default` outperformed or matched `ra-thin` on accuracy, billed tokens, `BTpS`, and latency — there is zero evidence here that `thinHarness()` is superior or non-inferior to `ra-default` on local models. `UNDERPOWERED` is not evidence of no effect (`qwen3:4b` had 120s wall timeouts in `h3-todo-heavy` and `h3-plan-only`; `cogito:8b` had 0 timeouts and read `BELOW` at `+4.4pp` / `-1.5%` billed tokens).

## Decision Rule (declared before running)

Session: `packages/benchmarks/src/sessions/thin-harness-regate.ts` (`thin-harness-regate`, v1.0.0), seeded at `4100`, 3 runs per cell, 5 deterministic H3 tasks (`h3-required-tools`, `h3-exact-value`, `h3-plan-only`, `h3-continuation`, `h3-todo-heavy`), local Ollama only (`$0.00`).

- Baseline: `ra-thin` (`{ tools: true, reasoning: true, workspace: true, thinHarness: true }` → `builder.withHarness(thinHarness())`)
- Candidate: `ra-default` (`{ tools: true, reasoning: true, workspace: true }`)
- Coded gate: `evaluateLiftGate` (`DEFAULT_LIFT_POLICY`: `>= 3pp` lift at 95% CI AND `<= 15%` billed-token overhead, `>= 2` tiers, `minRuns: 3`).

## Results Summary

| Metric | `cogito:8b` (`ra-thin` → `ra-default`) | `qwen3:4b` (`ra-thin` → `ra-default`) |
|---|---:|---:|
| Measured runs | 15/15 → 15/15 (0 timeouts) | 11/15 → 13/15 (4 → 2 timeouts at 120s) |
| Solved | 7/15 → 8/15 | 10/11 → 12/13 |
| Mean accuracy | 68.9% → 73.3% (**+4.4pp**) | 76.7% → 93.3% (+16.7pp, inconclusive) |
| Mean billed tokens | 6,848 → 6,744 (**−1.5%**) | 11,124 → 7,859 (gate **−16.5%**, pooled −29.4%) |
| `BTpS` (billed tok / solved) | 14,675 → 12,645 (**−13.8%**) | 12,236 → 8,514 (**−30.4%**) |
| Mean latency / run | 7.1s → 4.6s (**−35.2%**) | 49.1s → 32.3s (**−34.2%**) |
| Exact McNemar (gained/lost) | +1 / −0 of 15 (p=1.000) | +0 / −0 of 10 (p=1.000) |
| Min Holm-Fisher p | 1.000 | 1.000 |
| Run status non-success | 1/15 (7%) → 0/15 (0%) | 0/11 (0%) → 0/13 (0%) |
| Gate tier verdict | `BELOW` | `INCONCLUSIVE` |
| `runsNeeded` (80% power, 3pp) | 873/cell | 873/cell |

## Per-Task Observations

- **`qwen3:4b` efficiency gap:** On the three clean 3/3 tasks, `ra-default` used far fewer tokens and ran much faster than `ra-thin`:
  - `h3-required-tools`: 15,656 tok (74.7s) → 6,531 tok (27.4s)
  - `h3-exact-value`: 3,978 tok (14.2s) → 1,323 tok (2.3s)
  - `h3-continuation`: 3,757 tok (13.4s) → 1,193 tok (1.9s)
- **`qwen3:4b` wall timeouts:** `h3-todo-heavy` timed out 3/3 in `ra-thin` vs 3/3 solved in `ra-default` (15,939 tok, 70.5s). `h3-plan-only` timed out 1/3 in `ra-thin` and 2/3 in `ra-default` at the 120s cell wall.
- **`cogito:8b`:** `h3-required-tools` moved 44% → 78% (10,255 → 9,030 tok, 9.2s → 2.5s); `h3-todo-heavy` moved 50% → 39% (both within noise, Fisher p=1.000).

## Artifacts & Ledger

- `cogito-8b.json`, `qwen3-4b.json`, `merged.json`, `gate-output.txt` in this directory.
- Ledger: `wiki/Research/Harness-Reports/improvement-ledger.json` (94 entries).
- Next step if re-running for higher power: raise `timeoutMs` on `qwen3:4b` (≥240s) for `h3-plan-only` / `h3-todo-heavy` and optionally add a frontier tier (requires owner approval for paid API spend).
