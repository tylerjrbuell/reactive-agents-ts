---
type: research
status: complete
created: 2026-12-28
tags:
  - harness-report
  - h3
  - hil-r4d
  - runaway-recovery
  - thinking-runaway
  - stall-after-work
  - dead-keys
  - todowrapup
---

# HIL Round 4D — Targeted H3 Verdict: Post-Runaway Cascade Suppression (`guard:runaway_recovery:block`), WS2 Stall Forensics, and `todoWrapUp` Removal

**Date:** 2026-12-28  
**Candidate Workspace:** `82837a30b` + uncommitted HIL R4D WS1 & WS3 changes (freshly rebuilt `packages/reasoning` and `packages/runtime` dist; `reasoningDistHash: 8951ddd1f7639a17...`; `runaway_recovery` verified in dist; `todoWrapUp` = 0 in dist; `51/51` `bun run repo check --all`, `14/14` `adaptive-inactive-identity.test.ts`)  
**R4A Baseline SHA:** `6af99b531` (`wiki/Research/Harness-Reports/2026-12-28-h3-r4a-catalyst-sps-btps/after-hil-r4a.json`)  
**Phase 0 Baseline SHA:** `63e637679` (`/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/results.json`)  
**Results JSON:** `wiki/Research/Harness-Reports/2026-12-28-h3-r4d-runaway-cascade/after-hil-r4d.json` (10/10 cells, `remaining=0`)  
**Traces:** `/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/after-r4d-traces`  
**Ledger Entry:** `#99` (`27cb6eec-11c3-4cab-930c-f4c205e6282d`) in `wiki/Research/Harness-Reports/improvement-ledger.json` (`decision: "fixed"`, `status: "adopted"`)

---

## 1. Decision Rule & Hygiene Proof

- **Decision Rule (stated before measuring):** Evaluate HIL R4D WS1 (bounding `isThinkingRunawayRetry` output budget to `2048` on local tier without `+6000` thinking headroom and suppressing Stage-1 `4×` `maxTokens` escalation via `guard:runaway_recovery:block`) and WS3 (`todoWrapUp` dead-key removal) on the targeted 10-cell H3 slice (`qwen3:4b` × `{rw-7b, rw-2}` × `k=5`) against R4A (`after-hil-r4a.json`, 10 matched cells) via `h3/verdict.ts --reason harness:stall-after-work --mechanism guard:runaway_recovery:block`, plus a read-only comparison against Phase 0 (`results.json`, 10 matched cells).
  - **Success criteria:** `guard:runaway_recovery:block` fires in ≥1 after-run (non-`INERT`), zero `28800` `maxTokens` escalations occur on `qwen3:4b|rw-7b`, `iter=1` post-runaway cascade wall-time drops materially (eliminating 141–171s cascades and 180s aborts), and no new `harness:*` failure reason appears. Record ledger entry `#99` honestly regardless of verdict.
- **Host & Trace Hygiene:**
  - `ollama ps` before live H3: empty (`NAME ID SIZE PROCESSOR CONTEXT RUNNER UNTIL` — zero loaded models).
  - Owner Cortex dev server (`pid 3695182`): untouched.
  - `~/.reactive-agents/traces/*.jsonl`: `5765` before → `5765` after (**`0` leaked traces** across all 10 live runs; all R4D traces isolated under `/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/after-r4d-traces`).
  - Targeted H3 execution: 2 foreground chunks (`timeout 590`, `--budget-sec 585 --cell-timeout-sec 180 --start-margin-sec 100`, preflight `ok: true`, `ollamaClients: 0` on both passes), chunk 1 `ran=6 remaining=4`, chunk 2 `ran=4 remaining=0` (**`10/10` cells complete**).

---

## 2. Official Verdicts

### 2.1 vs R4A — Ledger Entry `#99` (`27cb6eec-11c3-4cab-930c-f4c205e6282d`)

```text
[verdict] MIXED SHA: the cells in these results files come from 2 commits (reported, not accepted or rejected).
[verdict]   6af99b531: 50 cell(s) in after-hil-r4a.json: qwen3:4b|rw-2|0, qwen3:4b|rw-7b|0, qwen3:4b|h3-todo-heavy|0, qwen3:4b|h3-continuation|0, qwen3:4b|h3-exact-value|0, cogito:8b|rw-2|0, cogito:8b|rw-7b|0, cogito:8b|h3-todo-heavy|0, cogito:8b|h3-continuation|0, cogito:8b|h3-exact-value|0, qwen3:4b|rw-2|1, qwen3:4b|rw-7b|1, qwen3:4b|h3-todo-heavy|1, qwen3:4b|h3-continuation|1, qwen3:4b|h3-exact-value|1, cogito:8b|rw-2|1, cogito:8b|rw-7b|1, cogito:8b|h3-todo-heavy|1, cogito:8b|h3-continuation|1, cogito:8b|h3-exact-value|1, qwen3:4b|rw-2|2, qwen3:4b|rw-7b|2, qwen3:4b|h3-todo-heavy|2, qwen3:4b|h3-continuation|2, qwen3:4b|h3-exact-value|2, cogito:8b|rw-2|2, cogito:8b|rw-7b|2, cogito:8b|h3-todo-heavy|2, cogito:8b|h3-continuation|2, cogito:8b|h3-exact-value|2, +20 more
[verdict]   82837a30b: 10 cell(s) in after-hil-r4d.json: qwen3:4b|rw-2|0, qwen3:4b|rw-7b|0, qwen3:4b|rw-2|1, qwen3:4b|rw-7b|1, qwen3:4b|rw-2|2, qwen3:4b|rw-7b|2, qwen3:4b|rw-2|3, qwen3:4b|rw-7b|3, qwen3:4b|rw-2|4, qwen3:4b|rw-7b|4
[verdict]   behavior packages 6af99b531..82837a30b: DIFFER in packages/llm-provider, packages/reasoning, packages/runtime (cells from these SHAs ran different code)
FIXED · harness:stall-after-work 1→0 · pass 1/10 → 0/10 (pooled -10pp; accuracy lift -6.7pp, within noise (qwen3:4b -6.7pp ±20.9 McNemar +0/-1 p=1.000)); BTpS 281357→n/a; timeouts 3→0 · mechanism guard:runaway_recovery:block fired 0/10 → 2/10
  overlap: reason dropped on [qwen3:4b|rw-7b]; mechanism fired on [qwen3:4b|rw-7b]; shared [qwen3:4b|rw-7b]
  activity changed: guard:terminal_decision:terminate 7/10→10/10; guard:final_turn_thinking:redirect 6/10→8/10; guard:runaway_recovery:block 0/10→2/10; guard:final_turn_thinking:pass@not-suppressed 3/10→1/10; decision:tool-failure-redirect:tool-recovery 1/10→0/10; guard:exit_gate:block 2/10→1/10
[verdict] recorded to wiki/Research/Harness-Reports/improvement-ledger.json (99 entries)
```

### 2.2 Read-Only vs Phase 0 (10 Matched Cells, No `--ledger`)

```text
[verdict] MIXED SHA: the cells in these results files come from 2 commits (reported, not accepted or rejected).
[verdict]   63e637679: 120 cell(s) in results.json: qwen3:4b|rw-2|0, qwen3:4b|rw-3|0, qwen3:4b|rw-6|0, qwen3:4b|rw-7b|0, qwen3:4b|rw-9|0, qwen3:4b|ab-trap-4|0, qwen3:4b|ab-trap-5|0, qwen3:4b|h3-plan-only|0, qwen3:4b|h3-todo-heavy|0, qwen3:4b|h3-required-tools|0, qwen3:4b|h3-continuation|0, qwen3:4b|h3-exact-value|0, cogito:8b|rw-2|0, cogito:8b|rw-3|0, cogito:8b|rw-6|0, cogito:8b|rw-7b|0, cogito:8b|rw-9|0, cogito:8b|ab-trap-4|0, cogito:8b|ab-trap-5|0, cogito:8b|h3-plan-only|0, cogito:8b|h3-todo-heavy|0, cogito:8b|h3-required-tools|0, cogito:8b|h3-continuation|0, cogito:8b|h3-exact-value|0, qwen3:4b|rw-2|1, qwen3:4b|rw-3|1, qwen3:4b|rw-6|1, qwen3:4b|rw-7b|1, qwen3:4b|rw-9|1, qwen3:4b|ab-trap-4|1, +90 more
[verdict]   82837a30b: 10 cell(s) in after-hil-r4d.json: qwen3:4b|rw-2|0, qwen3:4b|rw-7b|0, qwen3:4b|rw-2|1, qwen3:4b|rw-7b|1, qwen3:4b|rw-2|2, qwen3:4b|rw-7b|2, qwen3:4b|rw-2|3, qwen3:4b|rw-7b|3, qwen3:4b|rw-2|4, qwen3:4b|rw-7b|4
[verdict]   behavior packages 63e637679..82837a30b: DIFFER in packages/core, packages/llm-provider, packages/reasoning, packages/runtime, packages/tools (cells from these SHAs ran different code)
NO-CHANGE · harness:stall-after-work 0→0 · pass 0/10 → 0/10 (pooled +0pp; accuracy lift -3.3pp, within noise (qwen3:4b -3.3pp ±20.6 McNemar +0/-0 p=1.000)); timeouts 4→0 · mechanism guard:runaway_recovery:block fired 0/10 → 2/10; harness:stall-after-work absent from the baseline cells (wrong target?)
  activity changed: guard:kv_prefix_stability:pass@append-once-tool-result-budget 0/10→10/10; guard:terminal_decision:terminate 6/10→10/10; guard:observation_fidelity:pass@bounded-read-passthrough 0/10→2/10; guard:runaway_recovery:block 0/10→2/10; signal:redirect@loop/iterate-pass.ts:710:repeated-identical-failure 2/10→0/10; signal:redirect@loop/turn-guard-operations.ts:repeated-identical-failure 0/10→2/10
```

### Verdict Reading

- **Mechanism active & non-INERT:** `guard:runaway_recovery:block` fired in **`2/5` `qwen3:4b|rw-7b` runs** (`run1`, `run4`), overlapping the exact task (`qwen3:4b|rw-7b`) where R4A's timeouts and `harness:stall-after-work` occurred.
- **Zero timeouts & zero harness-attributable failures:** `environment:run-aborted` cell timeouts dropped **`3 → 0`** vs R4A and **`4 → 0`** vs Phase 0; `guard:terminal_decision:terminate` reached **`10/10`** (up from `7/10` in R4A and `6/10` in Phase 0), meaning every single run ended cleanly inside the kernel exit path rather than dying to the 180s cell timeout.
- **Wall-time & token delta:** Total wall-time fell **`-23.2%`** on `rw-7b` (`856.5s → 658.1s` vs R4A; **`-26.9%`** vs Phase 0's `900.3s`) and **`-18.9%`** pooled (`1,150.6s → 933.1s` vs R4A; **`-23.9%`** vs Phase 0's `1,225.5s`). Pooled billed tokens fell **`-3.0%`** vs R4A (`281,357 → 272,910`).
- **Pass-rate honesty:** Graded solves moved `1/10 → 0/10` vs R4A (`0/10 → 0/10` vs Phase 0), squarely within paired noise (`-6.7pp ±20.9`, McNemar `+0/-1 p=1.000` vs R4A). Because `solved=0/10` on this hard 2-task local-tier slice, `SpS` and `BTpS` are `n/a` in R4D. This is single-tier targeted verification (`qwen3:4b` only); cross-tier verification (`qwen3:4b` + `cogito:8b`) is still required before claiming full cross-tier KEEP.

---

## 3. Matched 10-Cell Metrics (`qwen3:4b`, `rw-7b` & `rw-2`, `k=5`)

| Scope / Run | Solved | Mean Acc | Mean Tok | Total Tok | Mean Iter | Total Wall | Mean Wall | SpS (s/solve) | BTpS (tok/solve) | Timeouts |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`rw-7b` — Phase 0** | 0/5 (0%) | 13.3% | 36,764 | 183,821 | 5.00 | 900.3s | 180.1s | n/a | n/a | 4 |
| **`rw-7b` — R4A** | 1/5 (20%) | 20.0% | 41,460 | 207,298 | 5.80 | 856.5s | 171.3s | 856.48s | 207,298 | 3 |
| **`rw-7b` — R4D** | **0/5 (0%)** | **13.3%** | **39,878** | **199,392** | **6.20** | **658.1s** | **131.6s** | **n/a** | **n/a** | **0** |
| *R4D vs R4A (`rw-7b`)* | *-20pp (noise)* | *-6.7pp* | **-3.8%** | **-3.8%** | *+0.40* | **-23.2%** | **-39.7s** | *n/a* | *n/a* | **-3** |
| *R4D vs Phase 0 (`rw-7b`)* | *0pp* | *0.0pp* | *+8.5%* | *+8.5%* | *+1.20* | **-26.9%** | **-48.5s** | *n/a* | *n/a* | **-4** |
| | | | | | | | | | | |
| **`rw-2` — Phase 0** | 0/5 (0%) | 43.3% | 15,555 | 77,775 | 2.00 | 325.1s | 65.0s | n/a | n/a | 0 |
| **`rw-2` — R4A** | 0/5 (0%) | 43.3% | 14,812 | 74,059 | 2.00 | 294.1s | 58.8s | n/a | n/a | 0 |
| **`rw-2` — R4D** | **0/5 (0%)** | **36.7%** | **14,704** | **73,518** | **2.00** | **275.0s** | **55.0s** | **n/a** | **n/a** | **0** |
| *R4D vs R4A (`rw-2`)* | *0pp* | *-6.7pp* | **-0.7%** | **-0.7%** | *0.00* | **-6.5%** | **-3.8s** | *n/a* | *n/a* | *0* |
| *R4D vs Phase 0 (`rw-2`)* | *0pp* | *-6.7pp* | **-5.5%** | **-5.5%** | *0.00* | **-15.4%** | **-10.0s** | *n/a* | *n/a* | *0* |
| | | | | | | | | | | |
| **Pooled — Phase 0** | 0/10 (0%) | 28.3% | 26,160 | 261,596 | 3.50 | 1,225.5s | 122.5s | n/a | n/a | 4 |
| **Pooled — R4A** | 1/10 (10%) | 31.7% | 28,136 | 281,357 | 3.90 | 1,150.6s | 115.1s | 1,150.63s | 281,357 | 3 |
| **Pooled — R4D** | **0/10 (0%)** | **25.0%** | **27,291** | **272,910** | **4.10** | **933.1s** | **93.3s** | **n/a** | **n/a** | **0** |
| *R4D vs R4A (Pooled)* | *-10pp (p=1.0)* | *-6.7pp* | **-3.0%** | **-3.0%** | *+0.20* | **-18.9%** | **-21.8s** | *n/a* | *n/a* | **-3** |
| *R4D vs Phase 0 (Pooled)* | *0pp (p=1.0)* | *-3.3pp* | *+4.3%* | *+4.3%* | *+0.60* | **-23.9%** | **-29.2s** | *n/a* | *n/a* | **-4** |

*(Note: Phase 0 `rw-7b|1` reached `180.1s` wall-time right as it emitted `end_turn` (`status=success`, `cause=wrong-answer`, `acc=0.67`), so `verdict.ts` counts `4` aborted timeouts in Phase 0, `3` in R4A, and `0` in R4D.)*

---

## 4. WS1 Verification — `guard:runaway_recovery:block`, Zero `28800` Escalations, and `iter=1` Wall-Time Deltas

WS1 bounds `isThinkingRunawayRetry` output budget without `+6000` thinking headroom (`2048` on local tier) and suppresses Stage-1 `4×` `maxTokens` (`7200 → 28800`) escalation after a post-runaway content truncation, emitting `guard:runaway_recovery:block` (`post-runaway-no-escalate`) and failing fast on exhaustion (`recoveryCount=2, exhausted=true`).

### 4.1 Per-Run `iter=1` Runaway Cascade Comparison (`qwen3:4b|rw-7b`)

| Run | `iter=1` Call Sequence (`maxTokens → tokensOut`, stop, wall) | `iter=1` Wall | `28800` Calls | `guard:runaway_recovery:block` | Total Wall | End Status / `terminatedBy` |
|---|---|---:|---:|---|---:|---|
| **Phase 0 `run0`** | `7200→7200` (47.6s) → `7200→7200` (47.5s) → **`28800→7687`** (51.2s) | **146.3s** | **1** | — | 180.1s | `aborted` |
| **Phase 0 `run3`** | `7200→7200` (46.6s) → `7200→7200` (46.6s) → **`28800→abort`** (65.3s) | **158.5s** | **1** | — | 180.0s | `aborted` |
| **Phase 0 `run4`** | `7200→7200` (47.2s) → `7200→7200` (47.2s) → **`28800→9657`** (66.0s) | **160.5s** | **1** | — | 180.1s | `aborted` |
| **R4A `run0`** | `7200→7200` (47.1s) → `7200→7200` (47.3s) → **`28800→11053`** (77.5s) | **171.8s** | **1** | — | 180.1s | `aborted` |
| **R4A `run2`** | `7200→7200` (47.1s) → `7200→7200` (47.3s) → **`28800→10287`** (71.2s) | **165.6s** | **1** | — | 180.1s | `aborted` |
| **R4A `run4`** | `7200→7200` (47.2s) → `7200→7200` (47.3s) → **`28800→abort`** (68.7s) | **163.2s** | **1** | — | 180.0s | `aborted` |
| **R4D `run1`** | `7200→7200` (47.2s, `seq=573`) → **`2048→2048`** (12.6s, `seq=588`) → **`2048→2048`** (12.4s, `seq=602`) | **72.2s** | **0** | `seq=591` (`rc=1, exh=false`); `seq=605` (`rc=2, exh=true`) | **87.3s** | `failure` / `thinking_runaway` (`seq=609`) |
| **R4D `run4`** | `7200→7200` (47.2s, `seq=656`) → **`2048→2048`** (12.5s, `seq=671`) → **`2048→2048`** (12.4s, `seq=685`) | **72.1s** | **0** | `seq=674` (`rc=1, exh=false`); `seq=688` (`rc=2, exh=true`) | **86.9s** | `failure` / `thinking_runaway` (`seq=692`) |

### 4.2 Non-Runaway R4D `qwen3:4b|rw-7b` Runs

- `run0` (`01MAXVSH6QFG2QAWB0VM0BNF20.jsonl`): `iter=1` 1 call (`26.1s`), 9 iters, `47,222` tok, `135.5s`, `end_turn` (`acc=0.00`, `28800` calls = `0`).
- `run2` (`01MAXW4EFS7MDNZE94RXVY9PQH.jsonl`): `iter=1` 1 call (`45.0s`), 8 iters, `50,457` tok, `176.7s`, `end_turn` (`acc=0.67`, `28800` calls = `0`).
- `run3` (`01MAXWBTBEWZ5VR4XC4XY5S3A7.jsonl`): `iter=1` 2 calls (`17.3s + 10.8s = 28.1s`), 10 iters, `61,066` tok, `171.7s`, `final_answer` (`acc=0.00`, `28800` calls = `0`).

### 4.3 Summary of WS1 Impact

- **`28800` escalations:** `4` runs (Phase 0) → `3` runs (R4A) → **`0` runs (R4D)**.
- **Mean `iter=1` runaway cascade wall-time:** `155.1s` (Phase 0) / `166.9s` (R4A) → **`72.15s` (R4D)** — **`-56.8%` (`-94.7s`)** vs R4A and **`-53.5%` (`-82.95s`)** vs Phase 0.
- **Total wall-time saved per runaway run:** **`~93s`** (`180.1s` aborted → `87.1s` clean fail-fast with salvaged partial findings) and **`~12.9k` tokens** saved vs R4A's aborted `run0`/`run2` (`~33.3k` → `~20.3k`).
- **Behavior note:** On both R4D runaway runs (`run1`, `run4`), `qwen3:4b` still dumped `8,000+` chars of prose into `content` (`toolCallCount=0`) at `maxTokens=2048` on both recovery retries, so WS1 converted unrecoverable 180s cell aborts into deterministic `87s` fail-fast terminations (`honestyLabel: "honest-failure"`).

---

## 5. WS2 Forensic Evidence — R4A `qwen3:4b|rw-7b|1` (`harness:stall-after-work`)

Forensic inspection of `/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/after-r4a-traces/qwen3_4b/ra-default/rw-7b/run1/01MAXMD5SCMFS9CAAF00DZR52W.jsonl` established that this run was a **genuine model stall with zero valid source reads and destructive file overwrites**, **not** a premature harness stall bug. No workaround was added to the stall guard or exit gate:

1. **`iter=0` (`seq=36–46`):** Model issued 3× `file-read` with `{offset: 0, limit: 0}` — all 3 failed validation (`offset must be a positive whole number; got 0`).
2. **`iter=1` (`seq=72–82`):** Model issued 3× `file-read` with `{offset: 1, limit: 0}` — all 3 failed validation (`limit must be a positive whole number; got 0`).
3. **`iter=2–6` (`seq=100–243`):** Having never read any source file, the model blindly overwrote `src/validator.ts`, `src/processor.ts`, and `src/pipeline.ts` (`seq=149–162`) with hallucinated stubs, wrote tests matching its own fake stubs, and ran `bun test`.
4. **`iter=7–10` (`seq=256, 274, 292, 310`):** Four consecutive `end_turn` prose replies ignoring `outstanding: ["call the file-read tool"]`.
5. **`iter=11` (`seq=318–319`):** `stall_deliverable` (`consecutiveStalled 4/4`) + `exit_gate` granted `deny-once`, explicitly naming `call the file-read tool`.
6. **`iter=11` (`seq=329, 340–342`):** Model called `file-read` with `{offset: 1, limit: 0}` **again** → failed (`ok=false`).
7. **`iter=12` (`seq=345–349`):** `stall_deliverable` terminated via `exit_gate` handoff (`consecutiveStalled 6/4`, `artifacts=9`, `status=failure`, unmet `tool:file-read; answer`).
8. **`eval-graded#366`:** `bun test ./hidden-reference.test.ts` exited `1` (`score=0`, `passed=false`).

---

## 6. WS3 Scope — Dead-Key Removal (`todoWrapUp`)

- **`todoWrapUp` (`RA_TODO_WRAPUP`)** was deleted completely across `packages/reasoning` and `packages/runtime` (`0` remaining references repo-wide, verified `0` in `packages/reasoning/dist/index.js` and `packages/runtime/dist/`, with zero `index.ts` edits).
- **Deferred keys:** Per coordinator ruling, `leanFinalTurn`, `wrapUpReserve`, and `planRecon` remain `@deprecated` in R4D because they carry cross-package schema, simulator, and UI couplings outside R4D's strict zero-overlap boundary (`packages/runtime/src/harness-schema.ts`, `packages/benchmarks/src/sim/mechanisms.ts`, and forbidden `apps/cortex/ui/src/lib/harness-toggles.ts`).

---

## 7. Attribution Breakdown (`rax:diagnose attribute --all`, Matched 10-Cell Slice)

| Verdict | Reason | Phase 0 (10 cells) | R4A (10 cells) | R4D (10 cells) | R4D Confidence & Runs |
|---|---|---:|---:|---:|---|
| `not-failed` | `not-failed` | 0 | 1 | 0 | — |
| `model` | `model:had-evidence-wrong-output` | 5 | 5 | **7** | `5` probable (`rw-2\|0..4`), `2` decisive (`rw-7b\|2,3`) |
| `environment` | `environment:run-aborted` | 4 | 3 | **0** | cleared (`-3` vs R4A, `-4` vs Phase 0) |
| **`harness`** | **`harness:tool-call-dropped`** | **1** | **0** | **0** | cleared |
| **`harness`** | **`harness:stall-after-work`** | **0** | **1** | **0** | cleared |
| `unattributed` | `unattributed` | 0 | 0 | **3** | `probable` (`rw-7b\|0, 1, 4`) |

### Forensic Note on the 3 `unattributed` Runs in R4D

1. **`rw-7b|1` (`01MAXVZH1PCFMA6C0VK3K4RT4Y.jsonl`) & `rw-7b|4` (`01MAXWJRYD8AV6BTA0MMTWJEH6.jsonl`) — Diagnostic Instrument Gap:** Both runs cleanly terminated via `terminatedBy: "thinking_runaway"` (`authority: "unclassified:thinking_runaway"`, `guard:runaway_recovery:block` with `exhausted=true`). Because `packages/diagnose` / `packages/trace` does not yet classify `terminatedBy: "thinking_runaway"` as a `cause` rule or `model:*` attribution reason, both surface as `cause=unexplained` and `unattributed`. This is a measuring-instrument gap (`packages/trace` / `packages/diagnose`), not a harness failure.
2. **`rw-7b|0` (`01MAXVSH6QFG2QAWB0VM0BNF20.jsonl`):** Model wrote `test.ts` on `iter=1` (`seq=155`) with `0` prior successful `file-read`s (`file-read` later called on `iter=2` with invalid `{offset: 1, limit: 0}`), triggering `unattributed` (`missing: a successful tool result before the divergence turn`).

---

## 8. Next HIL `SELECT` Recommendations

1. **Instrument fix (`packages/trace` + `packages/diagnose`, harness-warden authority):** Classify `terminatedBy: "thinking_runaway"` (`authority: "unclassified:thinking_runaway"`) in `rax-diagnose cause` and `attribute` so WS1 fail-fast runaway terminations attribute cleanly instead of inflating `unattributed` / `unexplained`.
2. **Cross-tier verification:** Run WS1 on `cogito:8b` (and full 12-task H3 sweep post-PR-#683) to satisfy the ≥2-tier bar before claiming cross-tier KEEP.
3. **Optional follow-up on `file-read` `limit: 0` parameter misuse (`qwen3:4b|rw-7b`):** Both R4A `rw-7b|1` and R4D `rw-7b|0` show `qwen3:4b` repeatedly passing `{offset: 1, limit: 0}` to `file-read` — worth evaluating whether the `file-read` schema description or error message should explicitly state "omit `offset` and `limit` to read the whole file".
