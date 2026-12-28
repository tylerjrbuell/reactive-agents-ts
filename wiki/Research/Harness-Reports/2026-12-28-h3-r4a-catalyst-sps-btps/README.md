---
type: research
status: complete
created: 2026-12-28
tags:
  - harness-report
  - h3
  - hil-r4a
  - catalyst
  - sps
  - btps
  - compact-schemas
  - input-prefetch
  - answer-turn-tool-call
  - l5-falsification
---

# HIL Round 4A — Targeted H3 Verdict: Catalyst SpS & BTpS, `harness:answer-turn-tool-call`, and WS5 L5 NO-GO Falsification

**Date:** 2026-12-28  
**Candidate Workspace:** `6af99b531` + uncommitted HIL R4A WS1–WS4 changes (freshly built `packages/reasoning`, `packages/runtime`, `packages/benchmarks` dist; `51/51` `bun run repo check --all`, `6822/6822` reasoning, `4588/4588` runtime)  
**R2b Baseline SHA:** `8c910a6ff` (`wiki/Research/Harness-Reports/2026-12-27-h3-r2-kv-cache-and-prompt/after-hil-r2b.json`)  
**Phase 0 Baseline SHA:** `63e637679` (`/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/results.json`)  
**Results JSON:** `wiki/Research/Harness-Reports/2026-12-28-h3-r4a-catalyst-sps-btps/after-hil-r4a.json` (50/50 cells, `remaining=0`)  
**Traces:** `/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/after-r4a-traces`  
**Ledger Entry:** `#98` (`48d8fd98-bd92-403f-bea1-b09850e6bd5b`) in `wiki/Research/Harness-Reports/improvement-ledger.json` (`decision: "shifted"`, `status: "rejected"`)

---

## 1. Decision Rule & Hygiene Proof

- **Decision Rule (stated before measuring):** Compare HIL R4A (`after-hil-r4a.json`, 50 matched cells: `qwen3:4b` and `cogito:8b` × `{h3-continuation, h3-exact-value, h3-todo-heavy, rw-2, rw-7b}` × `k=5`) against R2b (`after-hil-r2b.json`, 50 matched cells) via `h3/verdict.ts --reason harness:answer-turn-tool-call --mechanism compact_pinned_schemas`. Success requires `FIXED` or `IMPROVED` (`harness:answer-turn-tool-call` drops `3 → 0` with no other `harness:*` reason rising, `compact_pinned_schemas` is active/non-INERT on overlapping cells, paired pass rate does not resolvably regress, and `cogito:8b` / pooled SpS & BTpS improve). Record ledger entry `#98` honestly regardless of verdict, and run a read-only comparison against Phase 0 (50 matched cells, no `--ledger`).
- **Host & Trace Hygiene:**
  - `ollama ps` before live H3: empty.
  - Owner Cortex dev server (`pid 3695182`): untouched.
  - `~/.reactive-agents/traces/*.jsonl`: `5765` before → `5765` after (**`0` leaked traces** across all 50 runs; all R4A traces isolated under `/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/after-r4a-traces`).
  - Targeted H3 execution: 5 foreground chunks (`timeout 590`, `--budget-sec 585 --cell-timeout-sec 180 --start-margin-sec 100`), completed cleanly with `remaining=0` (`50/50` cells measured).

---

## 2. Official Verdict vs R2b (Ledger Entry `#98`)

```text
SHIFTED · harness:answer-turn-tool-call 3→0 · pass 28/50 → 26/50 (pooled -4pp; accuracy lift +0.3pp, within noise (cogito:8b -3.3pp ±13.4 McNemar +0/-3 p=0.250 | qwen3:4b +4.0pp ±11.2 McNemar +1/-0 p=1.000)); BTpS 41249→26603; timeouts 5→3 · mechanism compact_pinned_schemas fired 0/50 → 25/50; new harness reasons: harness:stall-after-work 0→1
  overlap: reason dropped on [cogito:8b|rw-7b]; mechanism fired on [cogito:8b|h3-continuation, cogito:8b|h3-exact-value, cogito:8b|h3-todo-heavy, cogito:8b|rw-2, cogito:8b|rw-7b]; shared [cogito:8b|rw-7b]
  activity changed: guard:compact_pinned_schemas:pass@mid-tier-compact-pinned 0/50→25/50; signal:redirect@capabilities/decide/arbitrator.ts:890:applyGroundedTerminalGate 8/50→0/50; signal:redirect@loop/turn-guard-operations.ts:grounding-redirect-trace 0/50→8/50; guard:duplicate_guard:redirect 15/50→7/50; guard:observation_fidelity:pass@bounded-read-passthrough 5/50→2/50; guard:exit_gate:terminate 4/50→1/50
```

### Verdict Reading

- **Target reason cleared (`3 → 0`):** `harness:answer-turn-tool-call` dropped from `3` decisive runs in R2b (all `cogito:8b|rw-7b`) to **`0`** in R4A. Total harness-attributable failures across all 50 runs fell from `3` (R2b) to **`1`** (R4A, `probable`).
- **Non-INERT mechanism confirmation:** `guard:compact_pinned_schemas:pass@mid-tier-compact-pinned` fired on **`25/50`** runs (`100%` of mid-tier `cogito:8b` cells, overlapping `cogito:8b|rw-7b`).
- **Why `SHIFTED` (not `FIXED`):** One single run (`qwen3:4b|rw-7b|1`, `01MAXMD5SCMFS9CAAF00DZR52W.jsonl`) shifted from a 180s `environment:run-aborted` timeout in R2b to finishing in `160.4s` (`12` iterations, `63,399` tok) where the exit gate / stall guard ended it as `harness:stall-after-work` (`probable`, `guard-fired#345 stall_deliverable: consecutiveStalled 6/4; artifacts=9`, authority `runtime-success-veto:outstanding-criteria`).
- **Headline efficiency breakthrough:**
  - **Pooled BTpS (Billed Tokens per Solve):** `41,249` (R2b) → **`26,603`** (**`-35.5%`** vs R2b, **`-18.0%`** vs Phase 0's `32,436` — beating Phase 0 for the first time!).
  - **Pooled Mean Tokens / Cell:** `23,100` (R2b) → **`13,834`** (**`-40.1%`** vs R2b, **`-11.1%`** vs Phase 0's `15,569`).
  - **`cogito:8b` Mean Tokens / Cell:** `33,010` (R2b) → **`12,949`** (**`-60.8%`** vs R2b, **`-24.6%`** vs Phase 0's `17,163`).
  - **`cogito:8b` BTpS:** `63,482` (R2b) → **`32,371`** (**`-49.0%`** vs R2b, **`-24.6%`** vs Phase 0's `42,908`).
  - **`qwen3:4b` SpS (Seconds per Solve):** `110.77s` (Phase 0) → `102.05s` (R2b) → **`95.30s`** (**`-6.6%`** vs R2b, **`-14.0%`** vs Phase 0), with `16/25` solved (first `qwen3:4b|rw-7b` solve since R1, timeouts `5 → 3`).
  - **Pooled SpS:** `80.65s` (Phase 0) → `73.03s` (R2b) → **`75.26s`** (**`-6.7%`** vs Phase 0; `+3.1%` vs R2b even though total wall time dropped `-4.3%` from `2,044.9s → 1,956.8s`, because pooled solves moved `28 → 26` within noise).

---

## 3. Matched 50-Cell Comparison: Phase 0 (`63e637679`), R2 (`38b97b150`), R2b (`8c910a6ff`), and R4A

Read-only `verdict.ts` vs Phase 0 (50 matched cells, no `--ledger`):

```text
NO-CHANGE · harness:answer-turn-tool-call 0→0 · pass 24/50 → 26/50 (pooled +4pp; accuracy lift +3.7pp, within noise (cogito:8b +2.0pp ±12.2 McNemar +0/-0 p=1.000 | qwen3:4b +5.3pp ±11.7 McNemar +2/-0 p=0.500)); BTpS 32436→26603; timeouts 4→3 · mechanism compact_pinned_schemas fired 0/50 → 25/50; new harness reasons: harness:stall-after-work 0→1; harness:answer-turn-tool-call absent from the baseline cells (wrong target?)
```

### 3.1 Tier & Pooled Summary (5 Targeted Tasks × `k=5` = 25 Cells/Tier, 50 Pooled)

| Scope / Run | Solved | Mean Acc | Mean Tok | Mean Iter | Total Wall | **SpS (s/solve)** | **BTpS (tok/solve)** | Timeouts |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Pooled — Phase 0** | 24/50 (48.0%) | 63.7% | 15,569 | 3.74 | 1,935.5s | 80.65s | 32,436 | 4 |
| **Pooled — R2** | 24/50 (48.0%) | 62.0% | 22,870 | 4.80 | 2,111.2s | 87.97s | 47,645 | 5 |
| **Pooled — R2b** | 28/50 (56.0%) | 67.0% | 23,100 | 4.78 | 2,044.9s | 73.03s | 41,249 | 5 |
| **Pooled — R4A** | **26/50 (52.0%)** | **67.3%** | **13,834** | **4.10** | **1,956.8s** | **75.26s** | **26,603** | **3** |
| *R4A vs R2b* | *-4.0pp* | *+0.3pp* | **-40.1%** | *-0.68* | **-4.3%** | *+3.1%* | **-35.5%** | **-2** |
| *R4A vs Phase 0* | *+4.0pp* | *+3.7pp* | **-11.1%** | *+0.36* | *+1.1%* | **-6.7%** | **-18.0%** | **-1** |
| | | | | | | | | |
| **`qwen3:4b` — Phase 0** | 14/25 (56.0%) | 67.3% | 13,975 | 2.48 | 1,550.8s | 110.77s | 24,956 | 4 |
| **`qwen3:4b` — R2b** | 15/25 (60.0%) | 68.7% | 13,189 | 2.28 | 1,530.7s | 102.05s | 21,981 | 5 |
| **`qwen3:4b` — R4A** | **16/25 (64.0%)** | **72.7%** | **14,719** | **2.56** | **1,524.7s** | **95.30s** | **22,998** | **3** |
| *R4A vs R2b* | *+4.0pp* | *+4.0pp* | *+11.6%* | *+0.28* | **-0.4%** | **-6.6%** | *+4.6%* | **-2** |
| *R4A vs Phase 0* | *+8.0pp* | *+5.3pp* | *+5.3%* | *+0.08* | **-1.7%** | **-14.0%** | **-7.8%** | **-1** |
| | | | | | | | | |
| **`cogito:8b` — Phase 0** | 10/25 (40.0%) | 60.0% | 17,163 | 5.00 | 384.7s | 38.47s | 42,908 | 0 |
| **`cogito:8b` — R2b** | 13/25 (52.0%) | 65.3% | 33,010 | 7.28 | 514.2s | 39.55s | 63,482 | 0 |
| **`cogito:8b` — R4A** | **10/25 (40.0%)** | **62.0%** | **12,949** | **5.64** | **432.1s** | **43.21s** | **32,371** | **0** |
| *R4A vs R2b* | *-12.0pp* | *-3.3pp* | **-60.8%** | **-1.64** | **-16.0%** | *+9.3%* | **-49.0%** | *0* |
| *R4A vs Phase 0* | *0.0pp* | *+2.0pp* | **-24.6%** | *+0.64* | *+12.3%* | *+12.3%* | **-24.6%** | *0* |

### 3.2 Per-Task Deltas (`k=5` per Tier)

#### `cogito:8b`

| Task | Phase 0 Solved / Acc / Tok (it, s) | R2b Solved / Acc / Tok (it, s) | R4A Solved / Acc / Tok (it, s) | R4A vs R2b Tok | R4A vs Phase 0 Tok |
|---|---:|---:|---:|---:|---:|
| `h3-continuation` | 5/5 · 100% · 3,743 (2.0, 4.1s) | 5/5 · 100% · 3,788 (2.0, 4.0s) | **5/5 · 100% · 771 (1.0, 3.2s)** | **-79.6%** | **-79.4%** |
| `h3-exact-value` | 5/5 · 100% · 4,784 (2.4, 5.4s) | 5/5 · 100% · 7,656 (3.6, 6.0s) | **5/5 · 100% · 2,168 (2.2, 4.0s)** | **-71.7%** | **-54.7%** |
| `h3-todo-heavy` | 0/5 · 13% · 31,103 (8.4, 23.5s) | 3/5 · 73% · 27,587 (7.8, 30.3s) | 0/5 · 20% · **15,621** (8.6, 23.4s) | **-43.4%** | **-49.8%** |
| `rw-2` | 0/5 · 53% · 19,307 (3.8, 17.6s) | 0/5 · 40% · 10,329 (2.4, 14.1s) | 0/5 · **50%** · **9,620** (3.2, 14.2s) | **-6.9%** | **-50.2%** |
| `rw-7b` | 0/5 · 33% · 26,880 (8.4, 26.4s) | 0/5 · 13% · 115,693 (20.6, 48.5s) | 0/5 · **40%** · **36,562** (13.2, 41.6s) | **-68.4%** | +36.0% |

#### `qwen3:4b`

| Task | Phase 0 Solved / Acc / Tok (it, s) | R2b Solved / Acc / Tok (it, s) | R4A Solved / Acc / Tok (it, s) | R4A vs R2b Tok | R4A vs Phase 0 Tok |
|---|---:|---:|---:|---:|---:|
| `h3-continuation` | 5/5 · 100% · 1,262 (1.0, 4.2s) | 5/5 · 100% · 1,273 (1.0, 4.2s) | **5/5 · 100% · 1,082 (1.0, 4.1s)** | **-15.0%** | **-14.3%** |
| `h3-exact-value` | 5/5 · 100% · 1,389 (1.0, 4.4s) | 5/5 · 100% · 1,421 (1.0, 4.4s) | **5/5 · 100% · 1,178 (1.0, 4.2s)** | **-17.1%** | **-15.2%** |
| `h3-todo-heavy` | 4/5 · 80% · 14,906 (3.4, 56.4s) | 5/5 · 100% · 12,287 (3.0, 51.5s) | **5/5 · 100%** · 15,062 (3.0, 66.5s) | +22.6% | +1.0% |
| `rw-2` | 0/5 · 43% · 15,555 (2.0, 65.0s) | 0/5 · 43% · 15,856 (2.0, 66.0s) | 0/5 · 43% · **14,812** (2.0, 58.8s) | **-6.6%** | **-4.8%** |
| `rw-7b` | 0/5 · 13% · 36,764 (5.0, 180.1s) | 0/5 · 0% · 35,106 (4.4, 180.0s) | **1/5 · 20%** · 41,460 (5.8, 171.3s) | +18.1% | +12.8% |

*(Note on `qwen3:4b|rw-7b` tokens: the `+18.1%` token rise reflects 2 runs completing deep work instead of dying at 180s after 3–5 iterations — `run3` solved `acc=1.00` in 9 iters / `55,643` tok / `155.9s`, and `run1` ran 12 iters / `63,399` tok / `160.4s`.)*

---

## 4. Workstream Verification (WS1–WS4)

### WS1 — Mid-Tier Compact Pinned Schemas (`compact_pinned_schemas`)

- Fired on **`25/25` `cogito:8b` runs** (`guard:compact_pinned_schemas:pass@mid-tier-compact-pinned`) and `0/25` `qwen3:4b` runs (already compact).
- Cut `cogito:8b` Turn-0 `tokensIn` by **`-29.2%` to `-59.9%`** (`-865` to `-1,293` tokens on iteration 0) across every task:

| Task | `cogito:8b` P0 T0 `tokensIn` | `cogito:8b` R2b T0 `tokensIn` | `cogito:8b` R4A T0 `tokensIn` | vs R2b | `qwen3:4b` R2b → R4A T0 `tokensIn` |
|---|---:|---:|---:|---:|---:|
| `h3-continuation` | 1,753 | 1,785 | **754** | **-57.8%** | 1,028 → **851** (-17.2%) |
| `h3-exact-value` | 1,845 | 1,880 | **816** | **-56.6%** | 1,130 → **914** (-19.1%) |
| `h3-todo-heavy` | 1,361 | 1,562 | **697** | **-55.4%** | 793 → 794 (+0.1%) |
| `rw-2` | 3,554 | 3,579 | **2,533** | **-29.2%** | 3,476 → **3,273** (-5.8%) |
| `rw-7b` | 1,966 | 2,157 | **864** | **-59.9%** | 962 → 970 (+0.8%) |

### WS2 — `input-prefetch` Contract Sync + 1-Line Tail Marker (Turn-0 Redundant `file-read`s)

Across the 30 runs/corpus where `input-prefetch` pre-loaded named input files (`h3-continuation`, `h3-exact-value`, `rw-2` × 2 tiers × `k=5`):

| Corpus | Prefetched Runs | Turn-0 Redundant Runs (Calls) | Any-Turn Redundant Runs (Calls) | Breakdown (`cogito:8b` T0) |
|---|---:|---:|---:|---|
| **Phase 0** | 30 | 13/30 (18 calls) | 13/30 (22 calls) | `h3-continuation` 5/5 (5c), `h3-exact-value` 5/5 (10c), `rw-2` 3/5 (3c) |
| **R2b** | 30 | 11/30 (16 calls) | 11/30 (24 calls) | `h3-continuation` 5/5 (5c), `h3-exact-value` 5/5 (10c), `rw-2` 1/5 (1c) |
| **R4A** | 30 | **1/30 (2 calls)** | **2/30 (4 calls)** | `h3-continuation` **0/5 (0c)**, `h3-exact-value` **1/5 (2c)**, `rw-2` **0/5 (0c)** |

- **`-90.9%` drop in Turn-0 redundant `file-read` runs vs R2b** (`11 → 1`; `-92.3%` vs Phase 0), eliminating the redundant Turn-0 round-trip on `5/5` `cogito:8b|h3-continuation` runs (`2.0 → 1.0` mean iterations, `3,788 → 771` billed tokens) and `4/5` `cogito:8b|h3-exact-value` runs (`3.6 → 2.2` mean iterations, `7,656 → 2,168` billed tokens).
- `qwen3:4b` remained `0/15` redundant reads across all three corpora while gaining `-17.2%` / `-19.1%` Turn-0 prompt reduction from the 1-line tail marker.

### WS3 — Stall Hold Cap, Distinct-Target `repetition_guard`, Compact Repeat Refusals & Answer-Turn Re-Ask

- **`harness:answer-turn-tool-call` (`3 → 0`):** `signal:redirect@exit-gate-answer-turn` fired on `4/5` `cogito:8b|rw-7b` runs (`run1`, `run2`, `run3`, `run4`) and recovered all 4 to clean `end_turn` text completions (`run1..run3` reached `acc=0.67`; mean `cogito:8b|rw-7b` accuracy jumped `13% → 40%`).
- **Duplicate/repeat loop collapse:** `guard:duplicate_guard:redirect` fell from `15/50` (R2b) / `18/50` (Phase 0) to **`7/50`**. On `cogito:8b|rw-7b`, peak single-run tokens fell from `260,523` (`rep=73`, `budget-cap`, `115.0s` in R2b `run3`) to **`50,516`** (`rep` max `19`), cutting `cogito:8b|rw-7b` mean billed tokens **`-68.4%`** (`115,693 → 36,562`).

### WS4 — Dead-Knob & Signal-Origin Hygiene (Scope Note)

- `recentObservationsLimit` was deleted from `ContextProfileSchema` (and its `DEAD-DEBT-REGISTERED` row removed from `packages/runtime/tests/w2-wave-census.test.ts`).
- Stale `file:line` signal origins were replaced with `module:symbol` origins — confirmed live in `verdict.ts` activity diff (`signal:redirect@capabilities/decide/arbitrator.ts:890:applyGroundedTerminalGate 8/50→0/50` → `signal:redirect@loop/turn-guard-operations.ts:grounding-redirect-trace 0/50→8/50`).
- `leanFinalTurn`, `wrapUpReserve`, `todoWrapUp`, and `planRecon` were marked `@deprecated` on `HarnessConfig` / `ResolvedHarness` rather than removed outright: full schema key removal is deferred post-PR-#683 because `packages/runtime/src/engine/execute-run-config.ts` lies inside PR #683's zero-overlap boundary and enforces `satisfies keyof ResolvedHarness`.

### Honest Note on `cogito:8b|h3-todo-heavy` (`3/5 → 0/5`)

Inspecting all 5 R4A traces confirms the `3/5 → 0/5` shift is pure model variance (`model:had-evidence-wrong-output` / `model:evidence-not-gathered`, well inside paired noise: `cogito:8b -3.3pp ±13.4, McNemar +0/-3 p=0.250`), not a harness regression:
- In `run0` and `run3`, `file-read` returned `1\t17` for `notes-1.txt`; `cogito:8b` misread the line number `1` as the file's integer, skipped reading `notes-2..6.txt`, and wrote `2, 4, 6, 8, 10, 12` (`run0`) or `2, 2, 2, 2, 2, 2` (`run3`) into `out-1..6.txt`.
- `run1` achieved `acc=0.83` (5/6 correct, missed `out-1.txt`), `run2` achieved `acc=0.17` (skipped reading `notes-2..6.txt`), and `run4` attempted speculative writes before reads (blocked by `write_before_read_guard`) and still computed wrong sums after reading.

---

## 5. WS5 L5 Offline Replay Falsification — **NO-GO**

Before touching `thinking-runaway.ts` (proposed L5 early thinking cut for `qwen3:4b|rw-7b`), we falsified the mechanism offline against recorded traces with **zero GPU calls**:

- **Corpus:** `110` recorded `qwen3:4b` traces across `{traces, after-r2-traces, after-r2b-traces}` (`296` `llm-exchange` turns, `115` valid tool-emitting turns, `14` `rw-7b` 180s aborts, `17` `thinking-runaway` turns).
- **Verdict: NO-GO** (`thinking-runaway.ts` left untouched).
  - Every `thinkingChars` threshold saving `>= 6.5s` (`<= 26,000` chars) exceeded the `< 10%` false-cut gate: **`10.4%`** at 26k, **`12.2%`** at 25k, **`18.3%`** at 20k, **`22.6%`** at 16k, and **`36.5%`** at 12k (**`10.0%–53.3%`** on passing tool-emitting runs).
  - Every `durationMs` threshold `<= 47s` exceeded `10%` (**`11.3%–86.1%`** false-cut rate).
  - The narrow `27k–29k` char band saves only `1.8–4.9s` before the existing `maxTokens=7200` cap (~`30.3k` median chars / `47.1s`) while still false-cutting passing `rw-6` / `h3-todo-heavy` runs and **`12.8%`** of valid `rw-7b` `file-write` turns.
  - N-gram repetition check on `8` captured `8,000`-char `rw-7b` `retry-content-runaway` turns confirmed non-looping verbose reasoning (8-gram unique ratio **`0.828–0.936`**, 12-gram **`0.897–0.981`**).
- **Root-Cause Surprise (Follow-Up Target for Next Cycle):** `8/14` `rw-7b` 180s aborts are driven by a post-runaway `iter=1` **3-call cascade burning `141.6–160.5s`**:
  1. Initial `thinking-runaway` burns `~47s`.
  2. Retry with `retryThinking: false` dumps chain-of-thought into `content` until `max_tokens`, bypassing `isThinkingRunaway`.
  3. Stage-1 `4×` `maxTokens` escalation (`7200 → 28800`) then burns **`48–66s`**, pushing the run over the 180s cell timeout.

---

## 6. R4A Attribution Breakdown (`rax:diagnose attribute --all`, 50 Runs)

| Verdict | Reason | R2b Count | R4A Count | Confidence (R4A) |
|---|---|---:|---:|---|
| `not-failed` | `not-failed` | 28 | 26 | — |
| `model` | `model:had-evidence-wrong-output` | 11 | 14 | — |
| `model` | `model:evidence-not-gathered` | 3 | 5 | — |
| `environment` | `environment:run-aborted` | 5 | 3 | — |
| `model` | `model:ignored-guidance` | 0 | 1 | — |
| **`harness`** | **`harness:stall-after-work`** | **0** | **1** | `probable` (`qwen3:4b\|rw-7b\|1`) |
| **`harness`** | **`harness:answer-turn-tool-call`** | **3** | **0** | cleared |
| `unattributed` | `unattributed` | 0 | 0 | — |

---

## 7. Next HIL `SELECT` Recommendations

1. **Post-runaway `iter=1` 3-call cascade (`qwen3:4b|rw-7b`, `environment:run-aborted` `5 → 3` remaining):** Prevent Stage-1 `4×` `maxTokens` (`7200 → 28800`) escalation immediately after a `retryThinking: false` content-runaway turn, directly targeting the `141.6–160.5s` abort cascade identified by the WS5 falsification study.
2. **Single remaining harness reason (`harness:stall-after-work`, `probable`, `qwen3:4b|rw-7b|1`):** Inspect `01MAXMD5SCMFS9CAAF00DZR52W.jsonl` (`guard-fired#345 stall_deliverable: consecutiveStalled 6/4; artifacts=9`) to determine whether `validator.test.ts` work was stalled on a tool-recovery loop vs ready for deliverable handoff.
3. **Full 12-task H3 sweep (post-PR-#683):** Given the `-35.5%` pooled BTpS reduction vs R2b (`-18.0%` vs Phase 0) and `-60.8%` `cogito:8b` token reduction, run the full 12-task H3 suite (`120` cells) once WS4 schema removal and the `iter=1` runaway cascade fix land.
