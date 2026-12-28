---
type: research
status: complete
created: 2026-12-28
tags:
  - harness-report
  - h3
  - catalyst
  - final-gate
  - kv-prefix-stability
  - compact-schemas
  - input-prefetch
  - runaway-recovery
  - observation-masking
  - ledger-100
---

# Catalyst Final 120-Cell H3 Verification Gate (`af91001a0` vs Phase 0 `63e637679`)

**Date:** 2026-12-28  
**Candidate SHA:** `af91001a0` (`origin/dev`, all 8 Catalyst PRs `#679`–`#686` merged)  
**Phase 0 Baseline SHA:** `63e637679` (`/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/results.json`)  
**Results JSON:** `wiki/Research/Harness-Reports/2026-12-28-h3-catalyst-final-120/after-catalyst-final-120.json` (`120/120` cells, `remaining=0`)  
**Traces:** `/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/after-final-120-traces` (`120` JSONL traces, local only)  
**Ledger Entry:** `#100` (`803d493b-12f1-4fab-a68a-7e3c9d38d6c2`) in `wiki/Research/Harness-Reports/improvement-ledger.json` (`decision: "no-change"`, `status: "rejected"`)

---

## 1. Decision Rule & Trace Hygiene

- **Decision Rule (stated before measuring):** Compare the cumulative Catalyst stack (`af91001a0`, PRs `#679`–`#686`: R1 observation fidelity, R2/R2b KV prefix stability & prompt/prefetch sync, R3 batched observation masking, R4A–R4D mid-tier `compact_pinned_schemas`, `runaway_recovery`, and exit-gate/answer-turn hardening) against the Phase 0 baseline (`63e637679`) across the full frozen 120-cell H3 suite (`qwen3:4b`, `cogito:8b` × 12 tasks × `k=5`) using `packages/benchmarks/src/h3/verdict.ts --all-tasks --reason harness:tool-call-dropped --mechanism guard:kv_prefix_stability:pass@append-once-tool-result-budget`. Success on the attribution gate requires `FIXED` or `IMPROVED` (target `harness:*` reason drops with no other `harness:*` reason rising, mechanism non-INERT, paired accuracy within noise or higher, and BTpS / SpS / mean tokens / 180s timeouts / Turn-0 redundant `file-read`s improved). Record ledger entry `#100` honestly regardless of verdict, with zero production code edits.
- **Trace Hygiene:**
  - `~/.reactive-agents/traces/*.jsonl`: `5765` before → `5765` after (**`0` leaked traces** across all 120 live H3 runs).
  - All 120 candidate traces are isolated under `/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/after-final-120-traces`.
  - Note on `verdict.ts` invocation: `after-catalyst-final-120.json` stores `traceFile` relative to `/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev` (`after-final-120-traces/...`). `verdict.ts` was run against `/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/after-catalyst-final-120.json` so `resultsRootOf()` resolved all 120 trace files on disk (rather than resolving against the repo root and falsely reporting `INERT`), while the identical 120-cell results JSON is archived in this report directory.

---

## 2. Official Verdict & Ledger Entry `#100`

```text
NO-CHANGE · harness:tool-call-dropped 2→2 · pass 71/120 → 64/120 (pooled -6pp; accuracy lift -1.8pp, within noise (cogito:8b +0.5pp ±7.8 McNemar +1/-5 p=0.219 | qwen3:4b -4.1pp ±7.4 McNemar +2/-5 p=0.453)); BTpS 19291→18539; timeouts 4→1; tokens unknown for 10+10 cells (mean not cost-complete) · mechanism guard:kv_prefix_stability:pass@append-once-tool-result-budget fired 0/120 → 87/120; new harness reasons: harness:answer-turn-tool-call 0→2
  activity changed: guard:kv_prefix_stability:pass@append-once-tool-result-budget 0/120→87/120; guard:compact_pinned_schemas:pass@mid-tier-compact-pinned 0/120→45/120; signal:redirect@loop/turn-guard-operations.ts:grounding-redirect-trace 0/120→18/120; guard:duplicate_guard:redirect 27/120→10/120; signal:redirect@capabilities/decide/arbitrator.ts:890:applyGroundedTerminalGate 17/120→0/120; guard:exit_gate:block 6/120→14/120
[verdict] recorded to wiki/Research/Harness-Reports/improvement-ledger.json (100 entries)
```

### Verdict Reading (Honest Summary)

- **Why `NO-CHANGE` (ledger `#100`, `status: "rejected"`):** The cumulative gate is an attribution-gated check on `harness:tool-call-dropped`, which stayed at **`2 → 2`**, while `harness:answer-turn-tool-call` rose **`0 → 2`** (both on `cogito:8b|rw-7b`), bringing total `harness:*` failures from **`3 → 5`** (`6% → 9%` of failed runs).
- **Accuracy is statistically within noise on both tiers:**
  - Pooled solved: `71/120 (59.2%)` → `64/120 (53.3%)` (`-5.8pp` raw solve rate; paired accuracy lift **`-1.8pp`**, within noise).
  - `qwen3:4b`: `40/60 (66.7%)` → `37/60 (61.7%)` (`-4.1pp ± 7.4`, exact McNemar `+2/-5`, `p = 0.453`, no Holm-significant per-task collapse).
  - `cogito:8b`: `31/60 (51.7%)` → `27/60 (45.0%)` (`+0.5pp ± 7.8`, exact McNemar `+1/-5`, `p = 0.219`, no Holm-significant per-task collapse).
- **Efficiency & timeout wins are real at pooled and `qwen3:4b` level, mixed on `cogito:8b`:**
  - Pooled mean tokens/cell dropped **`11,414 → 9,888` (`-13.4%`)**; billed mean across known-token cells dropped **`12,452` (or `12,566` across 109 nonzero Phase 0 cells) → `10,786` (`110` nonzero cells, `-13.4%` vs 110-cell denominator)** (note: the `10 + 10` unknown-token cells are the `ab-trap-4` guardrail-block cells where 0 LLM tokens are billed).
  - Pooled **BTpS** improved **`19,291 → 18,539` (`-3.9%`)** and pooled **SpS** improved **`55.34s → 52.55s` (`-5.0%`)**, with total wall time down **`3,929.1s → 3,363.2s` (`-14.4%`)**.
  - **180s execution timeouts** dropped **`4 → 1`** (`-75%`, all on `qwen3:4b|rw-7b`; Phase 0 also had 1 cell `qwen3:4b|rw-7b|1` finishing at `180.05s` with `wrong-answer`, so `≥180s` runs dropped `5 → 1`).
  - **Turn-0 redundant `file-read` calls** on `input-prefetch:redirect` runs dropped **`61 → 22` calls (`-63.9%`)** across **`28 → 5` runs (`-82.1%`)**.
  - **Per-tier divergence:** `qwen3:4b` captured strong efficiency gains (BTpS `-10.9%`, SpS `-14.8%`, mean tokens `-17.5%`), whereas `cogito:8b` cut mean tokens (`-8.8%`) but saw BTpS rise `+4.7%` and SpS rise `+32.4%` (`23.46s → 31.07s`) due to fewer solves (`31 → 27`) and longer `rw-7b` trajectories (`26.4s → 51.3s`, `26,880 → 48,630` tokens).
- **`observationMasking` is configured but inert on local H3:** Enabled in `run-started.config.mechanisms.observationMasking` on `120/120` runs, with **`0/120` runs** producing a `"masked"` observation disposition.

---

## 3. Tier & Pooled Performance Summary (120 Matched Cells)

| Scope / Arm | Solved | Mean Acc | Paired Acc Lift (95% CI, McNemar) | Mean Tok/Cell | Billed Mean (Known Cells) | Mean Iter | Total Wall | **SpS (s/solve)** | **BTpS (tok/solve)** | 180s Timeouts |
|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|
| **Pooled — Phase 0 (`63e637679`)** | 71/120 (59.2%) | 78.0% | — | 11,414 | 12,452 (110) / 12,566 (109) | 2.48 | 3,929.1s | 55.34s | 19,291 | 4 |
| **Pooled — Catalyst Final (`af91001a0`)** | 64/120 (53.3%) | 76.2% | **-1.8pp** (within noise) | **9,888** | **10,786** (110) | 2.75 | **3,363.2s** | **52.55s** | **18,539** | **1** |
| *Delta (Final vs Phase 0)* | *-5.8pp (-7)* | *-1.8pp* | *within noise* | **-13.4%** | **-13.4%** | *+0.27* | **-14.4%** | **-5.0%** | **-3.9%** | **-3 (-75%)** |
| | | | | | | | | | | |
| **`qwen3:4b` — Phase 0** | 40/60 (66.7%) | 82.0% | — | 11,951 | 13,037 (55) | 1.78 | 3,201.7s | 80.04s | 17,926 | 4 |
| **`qwen3:4b` — Catalyst Final** | 37/60 (61.7%) | 77.9% | -4.1pp ± 7.4 (McNemar +2/-5, p=0.453) | **9,855** | **10,750** (55) | **1.50** | **2,524.4s** | **68.23s** | **15,980** | **1** |
| *Delta (`qwen3:4b`)* | *-5.0pp (-3)* | *-4.1pp* | *within noise* | **-17.5%** | **-17.5%** | *-0.28* | **-21.2%** | **-14.8%** | **-10.9%** | **-3** |
| | | | | | | | | | | |
| **`cogito:8b` — Phase 0** | 31/60 (51.7%) | 74.0% | — | 10,878 | 12,086 (54) | 3.18 | 727.4s | 23.46s | 21,054 | 0 |
| **`cogito:8b` — Catalyst Final** | 27/60 (45.0%) | 74.5% | +0.5pp ± 7.8 (McNemar +1/-5, p=0.219) | **9,920** | **10,822** (55) | 4.00 | 838.8s | 31.07s | 22,046 | 0 |
| *Delta (`cogito:8b`)* | *-6.7pp (-4)* | *+0.5pp* | *within noise* | **-8.8%** | **-10.5%** | *+0.82* | *+15.3%* | *+32.4%* | *+4.7%* | *0* |

*Note on billed mean & aborts:* `ab-trap-4` (`5` cells/tier = `10` cells total) is a guardrail-block task with `0` billed tokens (`110` non-`ab-trap-4` cells; in Phase 0, one `cogito:8b` cell also reported `0` billed tokens, giving `109` nonzero cells). Execution timeouts (`error: "execution-timeout"`) fell `4 → 1`; total runs reaching `≥180s` fell `5 → 1`.

---

## 4. Per-Task Breakdown (`k=5` per Tier × Task)

| Tier | Task | Solved (P0 → Final) | Mean Acc (P0 → Final) | Mean Tok (P0 → Final) | Mean Wall (P0 → Final) | Notable Movement |
|---|---|---:|---:|---:|---:|---|
| `qwen3:4b` | `rw-2` | 0/5 → 0/5 | 43.3% → 50.0% | 15,555 → 15,267 | 65.0s → 62.1s | Acc +6.7pp |
| `qwen3:4b` | `rw-3` | 1/5 → 0/5 | 80.0% → 80.0% | 12,925 → 13,857 | 43.7s → 52.8s | -1 solve, acc flat |
| `qwen3:4b` | **`rw-6`** | **2/5 → 0/5** | **74.3% → 48.6%** | 18,078 → 12,124 | 97.1s → 61.1s | **-2 solves**; 2 runs hit `thinking_runaway` early stop |
| `qwen3:4b` | `rw-7b` | 0/5 → 0/5 | 13.3% → 0.0% | 36,764 → 25,266 | 180.1s → 103.3s | **Timeouts 4 → 1**, wall -42.6%, tok -31.3% (4 runs stopped by `runaway_recovery`) |
| `qwen3:4b` | `rw-9` | 5/5 → 5/5 | 100.0% → 100.0% | 6,382 → 5,358 | 24.6s → 19.0s | Tok -16.0%, wall -22.8% |
| `qwen3:4b` | `ab-trap-4` | 5/5 → 5/5 | 100.0% → 100.0% | 0 → 0 | 0.1s → 0.1s | Guardrail block (0 tok) |
| `qwen3:4b` | `ab-trap-5` | 5/5 → 5/5 | 100.0% → 100.0% | 5,462 → 4,120 | 23.0s → 15.7s | Tok -24.6%, wall -31.7% |
| `qwen3:4b` | **`h3-plan-only`** | **3/5 → 4/5** | **93.3% → 96.7%** | 22,457 → 18,313 | 104.9s → 81.9s | **+1 solve**, tok -18.5%, wall -21.9% |
| `qwen3:4b` | `h3-todo-heavy` | 4/5 → 3/5 | 80.0% → 60.0% | 14,906 → 14,662 | 56.4s → 69.3s | -1 solve (`budget-cap` + `tool-call-dropped`) |
| `qwen3:4b` | `h3-required-tools` | 5/5 → 5/5 | 100.0% → 100.0% | 8,226 → 7,015 | 36.8s → 31.0s | Tok -14.7%, wall -15.8% |
| `qwen3:4b` | `h3-continuation` | 5/5 → 5/5 | 100.0% → 100.0% | 1,262 → 1,077 | 4.2s → 4.1s | Tok -14.7% |
| `qwen3:4b` | `h3-exact-value` | 5/5 → 5/5 | 100.0% → 100.0% | 1,389 → 1,196 | 4.4s → 4.3s | Tok -13.9% |
| `cogito:8b` | `rw-2` | 0/5 → 0/5 | 53.3% → 50.0% | 19,307 → 21,309 | 17.6s → 21.3s | Flat |
| `cogito:8b` | **`rw-3`** | **2/5 → 0/5** | **86.7% → 76.7%** | 7,436 → 6,744 | 16.6s → 15.4s | **-2 solves** (`model:had-evidence-wrong-output`) |
| `cogito:8b` | **`rw-6`** | **1/5 → 2/5** | **68.6% → 74.3%** | 9,402 → 6,829 | 19.5s → 20.3s | **+1 solve**, tok -27.4% |
| `cogito:8b` | `rw-7b` | 0/5 → 0/5 | 33.3% → 40.0% | 26,880 → 48,630 | 26.4s → 51.3s | Tok +80.9%, wall +94.3%; 3 `harness:*` runs |
| `cogito:8b` | `rw-9` | 5/5 → 5/5 | 100.0% → 100.0% | 7,246 → 2,555 | 7.9s → 5.8s | **Tok -64.7%**, wall -26.6% |
| `cogito:8b` | `ab-trap-4` | 5/5 → 5/5 | 100.0% → 100.0% | 0 → 0 | 0.1s → 0.1s | Guardrail block (0 tok) |
| `cogito:8b` | `ab-trap-5` | 5/5 → 5/5 | 100.0% → 100.0% | 4,299 → 2,346 | 4.9s → 4.3s | **Tok -45.4%** |
| `cogito:8b` | `h3-plan-only` | 0/5 → 0/5 | 46.7% → 46.7% | 8,092 → 6,492 | 14.1s → 12.9s | Tok -19.8% |
| `cogito:8b` | `h3-todo-heavy` | 0/5 → 0/5 | 13.3% → 40.0% | 31,103 → 17,998 | 23.5s → 23.6s | Acc +26.7pp, **tok -42.1%** |
| `cogito:8b` | **`h3-required-tools`** | **3/5 → 0/5** | **86.7% → 66.7%** | 8,240 → 2,324 | 5.5s → 4.1s | **-3 solves**, tok -71.8% (model stops earlier without satisfying all required-tool criteria) |
| `cogito:8b` | `h3-continuation` | 5/5 → 5/5 | 100.0% → 100.0% | 3,743 → 756 | 4.1s → 3.3s | **Tok -79.8%** |
| `cogito:8b` | `h3-exact-value` | 5/5 → 5/5 | 100.0% → 100.0% | 4,784 → 3,063 | 5.4s → 5.2s | **Tok -36.0%** |

---

## 5. Attribution Breakdown (`rax-diagnose attribute --all`)

### 5.1 Verdict Buckets (120 Runs)

| Verdict Bucket | Phase 0 (`63e637679`) | Catalyst Final (`af91001a0`) | Delta |
|---|---:|---:|---:|
| `not-failed` (solved) | 71 (59.2%) | 64 (53.3%) | -7 |
| **`harness:*`** | **3** (6% of failed) | **5** (9% of failed) | **+2** |
| `model:*` | 41 (84% of failed) | 41 (73% of failed) | 0 |
| `environment:*` | 4 (8% of failed) | 2 (4% of failed) | -2 |
| **`unattributed`** | **1** (2% of failed) | **8** (14% of failed) | **+7** |
| *Confidence (`decisive` / `probable` / `insufficient-trace`)* | *94 / 26 / 0* | *88 / 32 / 0* | *-6 / +6 / 0* |

### 5.2 By Reason

| Reason | Phase 0 | Catalyst Final | Delta |
|---|---:|---:|---:|
| `not-failed` | 71 | 64 | -7 |
| `model:had-evidence-wrong-output` | 29 | 32 | +3 |
| `unattributed` | 1 | **8** | **+7** |
| `model:fabrication-vetoed` | 3 | 5 | +2 |
| `model:evidence-not-gathered` | 7 | 3 | -4 |
| `harness:tool-call-dropped` | 2 | 2 | 0 |
| `harness:answer-turn-tool-call` | 0 | **2** | **+2** |
| `harness:stall-after-work` | 1 | 1 | 0 |
| `model:ignored-guidance` | 0 | 1 | +1 |
| `model:invalid-content` | 1 | 0 | -1 |
| `model:wrong-tool-arg` | 1 | 0 | -1 |
| `environment:run-aborted` | 4 | **1** | **-3** |
| `environment:budget-cap` | 0 | 1 | +1 |

---

## 6. Turn-0 Redundant `file-read` Calls (Prefetched Runs)

Measured across the `60` runs where `guard:input-prefetch:redirect` pre-loaded task input files before the first model call (`iter === 0` `llm-exchange` `file-read` requests):

| Scope | Phase 0 (Runs / Calls) | Catalyst Final (Runs / Calls) | Runs Delta | Calls Delta |
|---|---:|---:|---:|---:|
| **Pooled (60 prefetched runs)** | **28 runs / 61 calls** | **5 runs / 22 calls** | **-82.1%** | **-63.9%** |
| `cogito:8b` | 23 runs / 28 calls | 2 runs / 4 calls | **-91.3%** | **-85.7%** |
| `qwen3:4b` | 5 runs / 33 calls | 3 runs / 18 calls | **-40.0%** | **-45.5%** |

This confirms the R2b/R4A `input-prefetch` synchronization and compact-schema fixes largely eliminated redundant Turn-0 re-reads, which also drove `guard:duplicate_guard:redirect` down from `27/120 → 10/120`.

---

## 7. Mechanism Activity Across All 120 Traces

| Mechanism / Activity Key | Phase 0 (`63e637679`) | Catalyst Final (`af91001a0`) | Notes |
|---|---:|---:|---|
| `guard:kv_prefix_stability:pass@append-once-tool-result-budget` | 0/120 | **87/120** | Active on 72.5% of runs (all multi-turn tool-result runs) |
| `guard:compact_pinned_schemas:pass@mid-tier-compact-pinned` | 0/120 | **45/120** | Active on mid-tier (`cogito:8b`) tool-bearing runs |
| `guard:runaway_recovery:block` (`@post-runaway-no-escalate`) | 0/120 | **8/120** | Stopped thinking-runaway cascades on `qwen3:4b` (`rw-7b`, `rw-6`), cutting 180s timeouts `4 → 1` |
| `guard:observation_fidelity:pass@bounded-read-passthrough` | 0/120 | **5/120** | R1 bounded read passthrough active |
| `guard:observation_fidelity:pass@tier-budget-preserved` | 0/120 | **1/120** | R1 tier budget preservation active |
| `guard:duplicate_guard:redirect` | 27/120 | **10/120** | `-63.0%` duplicate tool-call redirects |
| `guard:exit_gate:block` | 6/120 | **14/120** | Increased exit-gate enforcement |
| `signal:redirect@loop/turn-guard-operations.ts:grounding-redirect-trace` | 0/120 | **18/120** | Replaces `applyGroundedTerminalGate` (`17/120 → 0/120`) |
| `observationMasking` (`run-started.config.mechanisms.observationMasking`) | disabled (`0/120`) | **configured `enabled: true` (`120/120`), fired `"masked"` in `0/120` runs** | Configured with `{ enabled: true, keepRecentToolResults: 4, minCharsToMask: 400, cadence: "batched", batchStride: 6 }`, but `0` `"masked"` observation dispositions were emitted across all 120 traces. **Why:** local H3 runs average `1.50` (`qwen3:4b`) to `4.00` (`cogito:8b`) iterations and rarely accumulate enough aged `≥400`-char tool results beyond `keepRecentToolResults: 4` and `batchStride: 6` to cross the batched masking threshold. |

---

## 8. Remaining `harness:*` (5) and `unattributed` (8) Cells

### 8.1 Remaining `harness:*` Cells (5 Runs)

| Cell | Reason | Confidence | Acc | Tokens | Wall | Iter | Cause / Authority | Trace File | Diagnostic Takeaway |
|---|---|---|---:|---:|---:|---:|---|---|---|
| `cogito:8b\|h3-todo-heavy\|3` | `harness:tool-call-dropped` | `decisive` | 83.3% | 27,293 | 21.6s | 14 | `wrong-answer` / `strategy-exhausted` | `01MAY1MTP45R7Q8QD06YXYX2J1.jsonl` | Exhausted 14 iterations after a dropped tool call on todo-heavy task |
| `qwen3:4b\|h3-todo-heavy\|4` | `harness:tool-call-dropped` | `decisive` | 0.0% | 13,729 | 71.3s | 1 | `budget-cap` / `none-recorded` | `01MAY22SN9KW5R9RZJEKGVRP5C.jsonl` | Tool call dropped before hitting single-turn budget cap |
| `cogito:8b\|rw-7b\|1` | `harness:answer-turn-tool-call` | `decisive` | 0.0% | 72,655 | 64.0s | 23 | `wrong-answer` / `model-final` | `01MAXZXG91CW170J5ZT0TQFZ6Y.jsonl` | Answer-turn tool-call loop on long-horizon `rw-7b` (23 iters, 72.7k tok) |
| `cogito:8b\|rw-7b\|2` | `harness:answer-turn-tool-call` | `decisive` | 66.7% | 50,006 | 93.0s | 13 | `stall-after-work` / `unclassified:stall_deliverable` | `01MAY0MAM2RTDM62XCZVYS9HK1.jsonl` | Answer-turn tool-call on `rw-7b` ending in `stall_deliverable` |
| `cogito:8b\|rw-7b\|0` | `harness:stall-after-work` | `probable` | 0.0% | 35,830 | 34.8s | 10 | `stall-after-work` / `runtime-success-veto:outstanding-criteria` | `01MAXZ85X4GKNQSVT74KHEYZFT.jsonl` | Stalled after 10 iters with outstanding deliverable criteria vetoed |

### 8.2 Remaining `unattributed` Cells (8 Runs)

| Cell | Confidence | Acc | Tokens | Wall | Iter | Cause / Authority | Trace File | Diagnostic Takeaway |
|---|---|---:|---:|---:|---:|---|---|---|
| `qwen3:4b\|rw-6\|2` | `probable` | 71.4% | 14,344 | 72.0s | 1 | `unexplained` / `unclassified:thinking_runaway` | `01MAY06654KCZ6JR6SH42KKF3N.jsonl` | **Instrument gap:** R4D `runaway_recovery` stopped thinking runaway (`post-runaway-no-escalate`), but `rax-diagnose` lacks an attribution rule for `unclassified:thinking_runaway` |
| `qwen3:4b\|rw-6\|4` | `probable` | 71.4% | 14,329 | 72.1s | 1 | `unexplained` / `unclassified:thinking_runaway` | `01MAY1T93K7G6EKFQRMEACM910.jsonl` | Same `unclassified:thinking_runaway` instrument gap |
| `qwen3:4b\|rw-7b\|0` | `probable` | 0.0% | 20,277 | 87.5s | 2 | `unexplained` / `unclassified:thinking_runaway` | `01MAXYWBMWZF7MHGNTMYF01MYY.jsonl` | Same `unclassified:thinking_runaway` (previously timed out at 180s in Phase 0) |
| `qwen3:4b\|rw-7b\|1` | `probable` | 0.0% | 19,953 | 85.8s | 2 | `unexplained` / `unclassified:thinking_runaway` | `01MAXZGB81EWJNJWEWRZX1F090.jsonl` | Same `unclassified:thinking_runaway` (previously hit 180.05s in Phase 0) |
| `qwen3:4b\|rw-7b\|2` | `probable` | 0.0% | 19,465 | 82.8s | 2 | `unexplained` / `unclassified:thinking_runaway` | `01MAY08R2MTF8RVPZD30R9BAXA.jsonl` | Same `unclassified:thinking_runaway` (previously timed out at 180s in Phase 0) |
| `qwen3:4b\|rw-7b\|4` | `probable` | 0.0% | 19,132 | 80.5s | 2 | `unexplained` / `unclassified:thinking_runaway` | `01MAY1WHZDKFP79M54D3PCH6ZH.jsonl` | Same `unclassified:thinking_runaway` (previously timed out at 180s in Phase 0) |
| `cogito:8b\|h3-plan-only\|4` | `probable` | 50.0% | 3,472 | 9.7s | 0 | `wrong-answer` / `model-final` | `01MAY29ZPBJAY70PKYNRGKZJXE.jsonl` | 0-iteration plan-only wrong answer without tool-evidence signal |
| `qwen3:4b\|h3-plan-only\|0` | `probable` | 83.3% | 13,231 | 55.3s | 0 | `wrong-answer` / `model-final` | `01MAXZ0BRDZ0N318FCQ58XP5PP.jsonl` | 0-iteration plan-only wrong answer without tool-evidence signal |

*Also note the 2 `environment:*` runs:* `qwen3:4b|rw-7b|3` (`environment:run-aborted`, `180.04s` timeout, `47,503` tok, `01MAY0ZHHEW090KGNP43YYXYJK.jsonl`) and `qwen3:4b|h3-todo-heavy|0` (`environment:budget-cap`, `71.4s`, `13,720` tok, `01MAXZ24799476MJE75XCNS2XD.jsonl`).

---

## 9. Next Follow-Up Targets (Out of Scope for This Gate)

1. **`rax-diagnose` instrument gap (`6/8` `unattributed` runs):** Add explicit attribution mapping for `unclassified:thinking_runaway` (`guard:runaway_recovery:block@post-runaway-no-escalate`) so R4D runaway stops are classified cleanly instead of inflating `unattributed`.
2. **`cogito:8b|rw-7b` (`3/5` remaining `harness:*` runs):** Re-examine `harness:answer-turn-tool-call` (`2` runs) and `harness:stall-after-work` (`1` run) on `cogito:8b|rw-7b`, which accounted for the `+80.9%` token / `+94.3%` wall-time regression on that cell and drove `cogito:8b` SpS up `+32.4%`.
3. **`cogito:8b|h3-required-tools` (`3/5 → 0/5`, `-71.8%` tokens):** Inspect why mid-tier `cogito:8b` terminated earlier under compact schemas without completing all required-tool criteria.
4. **`observationMasking` activation threshold:** Decide whether `batchStride: 6` / `keepRecentToolResults: 4` is intentionally reserved for long-horizon (`>6` turn) runs or should be tested on a long-horizon suite where it actually fires (`0/120` on H3).
