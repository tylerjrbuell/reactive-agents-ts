---
type: research
status: complete
created: 2026-12-27
tags:
  - harness-report
  - h3
  - hil-r2
  - kv-cache
  - prompt-bloat
  - evidence-withheld
---

# HIL Round 2 — Targeted H3 Verdict: KV-Cache Prefix Stability, Turn-0 Prompt Slimming, and `harness:evidence-withheld`

**Date:** 2026-12-27  
**Candidate SHA:** `38b97b150` (on top of `5e13225c9`: kernel-warden + cortex-warden HIL R2 fixes)  
**R1 Baseline SHA:** `8c5fb7568` (`wiki/Research/Harness-Reports/2026-12-27-h3-r1-observation-fidelity/after-r1-observation-fidelity.json`)  
**Phase 0 Baseline SHA:** `63e637679` (`/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/results.json`)  
**Ledger Entry:** `#96` in `wiki/Research/Harness-Reports/improvement-ledger.json` (`decision: "inert"`, `status: "rejected"`)

---

## 1. Decision Rule & Hygiene Proof

- **Decision Rule (stated before measuring):** Compare R2 (`after-hil-r2.json`, 50 cells: `qwen3:4b` and `cogito:8b` × 5 tasks × `k=5`) against R1 (`after-r1-observation-fidelity.json`) with `h3/verdict.ts --reason harness:evidence-withheld --mechanism kv_prefix_stability`. Success requires `FIXED` (`harness:evidence-withheld` drops to 0, `kv_prefix_stability` fires on overlapping dropped cells, no new `harness:*` reason rises, paired pass rate does not resolvably regress). Record ledger entry `#96` honestly regardless of verdict. Separately compare R2 against Phase 0 baseline (read-only) across all 5 targeted tasks to quantify `cogito:8b` and `qwen3:4b` billed-token deltas and pass rates.
- **Host & Trace Hygiene:**
  - `ollama ps` before live H3: empty.
  - Cortex dev server (`pid 3695182`): untouched (no `--allow-contention` needed).
  - `~/.reactive-agents/traces/*.jsonl`: `5747` before → `5747` after (**`0` leaked traces** across all 50 cells; all R2 traces isolated under `/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/after-r2-traces`).
  - Targeted H3 execution: 5 foreground chunks (`--budget-sec 585 --cell-timeout-sec 180 --start-margin-sec 100`), finished with `remaining=0` (`50/50` cells measured).
  - Benchmark pin update: `packages/benchmarks/tests/adaptive-inactive-identity.test.ts` updated for Turn-0 `recall` default-on; `bun run repo verify packages/benchmarks` passed (`0` failures).

---

## 2. Official Verdict vs R1 (Ledger Entry `#96`)

```text
INERT · harness:evidence-withheld 1→0 · pass 6/30 → 24/50 (pooled +28pp; accuracy lift -2.8pp, within noise (cogito:8b +3.3pp ±17.7 McNemar +1/-0 p=1.000 | qwen3:4b -8.9pp ±15.9 McNemar +0/-2 p=0.500)); BTpS 114761→47645; timeouts 4→5 · mechanism kv_prefix_stability fired 0/30 → 0/50 (never ran: no delta is creditable to it); new harness reasons: harness:answer-turn-tool-call 0→2, harness:tool-call-dropped 0→1
  overlap: reason dropped on [cogito:8b|rw-7b]; mechanism fired on [none]; shared [none]
  activity changed: guard:input-prefetch:redirect 10/30→30/50; guard:tool_call_extracted:warn 7/30→4/50; signal:redirect@unresolved-tool-call-guard 7/30→4/50; guard:final_turn_thinking:redirect 7/30→18/50; guard:tool-gate:block 4/30→1/50; guard:exit_gate:block 1/30→7/50
```

### Three Critical Findings Behind the `INERT` Verdict

1. **Instrument Gap (`kv_prefix_stability` fired in 50/50 raw traces, invisible to `mechanismActivity`):**
   - `grep -rl '"guard":"kv_prefix_stability"'` confirms the guard emitted in **50/50** R2 traces, and `toolSurfaceDiff` was empty on **247/255** LLM calls (the only 8 non-empty diffs were explicit answer-turn tool withholdings `toolsShipped: []` and restore; zero mid-run `recall` additions).
   - However, `packages/reasoning/src/kernel/capabilities/reason/think.ts:297-305` emitted `outcome: "pass"` **without `metadata.cause`**. `packages/trace/src/activity.ts:89-93` (`passQualifier`) ignores `outcome: "pass"` events lacking `metadata.cause` (filtering routine passes), so `mechanismActivity()` saw `0/50` and `verdict.ts` ruled `INERT`.
2. **Even With the Instrument Fixed, R2 vs R1 Would Still Be `SHIFTED` (Not `FIXED`):**
   - `harness:evidence-withheld` dropped `1 → 0` (cleared on `cogito:8b|rw-7b`).
   - Two other `harness:*` reasons rose across the 50 R2 runs:
     - `harness:answer-turn-tool-call` (`0 → 2`, both `decisive`): `cogito:8b|h3-exact-value|1` (`01MAX84BHSB2005H77N21CRWHK.jsonl`, `seq 1679`) and `cogito:8b|rw-7b|4` (`01MAX9VRCQ6HM924CAMQCAD0Y9.jsonl`, `seq 1419`) — exit gate withheld tools on the answer turn, and `cogito:8b` printed a JSON `file-read` call as its final answer.
     - `harness:tool-call-dropped` (`0 → 1`, `decisive`): `qwen3:4b|h3-todo-heavy|4` (`01MAX9NMHZ6D5C7H2E7VKT37M9.jsonl`, `seq 432–443`) — pending-batch rule dropped a native `file-read` call unrun after repeated failures.
3. **Asymmetric Task-Set Note (R1 vs R2):**
   - R1 ran 4 tasks (`rw-2`, `rw-6`, `rw-7b`, `h3-todo-heavy`); R2 ran 5 tasks (`h3-continuation`, `h3-exact-value`, `h3-todo-heavy`, `rw-2`, `rw-7b`).
   - Consequently, `verdict.ts` matched only the 30 overlapping cells in `before` (`6/30`) against all 50 cells in `after` (`24/50`), making the pooled `+28pp` and BTpS `114,761 → 47,645` headline an artifact of including the two easy tasks (`h3-continuation`, `h3-exact-value`) in `after` only. On the 3 overlapping tasks (`30` cells), solved moved **`6/30 → 5/30`** (`qwen3:4b` `6/15 → 4/15`, `cogito:8b` `0/15 → 1/15`), and the paired-by-task accuracy lift (`-2.8pp`, within noise) is the honest read.

---

## 3. R2 vs Phase 0 Baseline (`63e637679`, 50 Matched Cells) & R1 (`8c5fb7568`, 30 Overlapping Cells)

Read-only `verdict.ts --before Phase0 --after R2` (50 exact matched cells):
- **Pooled Solved:** `24/50` (48.0%) → `24/50` (48.0%) (`+0pp`; paired accuracy lift `-1.7pp`, within noise: `cogito:8b -2.0pp ±12.5 McNemar +1/-1 p=1.000`, `qwen3:4b -1.3pp ±11.7 McNemar +1/-1 p=1.000`).
- **Pooled Mean Billed Tokens:** `15,569` → `22,870` tok/cell (**`+46.9%`**).
- **Pooled BTpS:** `32,436` → `47,645` (**`+46.9%`**).
- **Timeouts (`aborted`):** `4` → `5` (`qwen3:4b|rw-7b` `4/5 → 5/5`).

### Per-Tier Summary (5 Targeted Tasks, 25 Cells/Tier)

| Tier | Phase 0 Solved | R2 Solved | Pass Delta | Phase 0 Mean Tok | R2 Mean Tok | Token Delta vs Phase 0 |
|---|---:|---:|---:|---:|---:|---:|
| `qwen3:4b` | 14/25 (56.0%) | 14/25 (56.0%) | +0.0pp | 13,975 | 15,069 | **+7.8%** |
| `cogito:8b` | 10/25 (40.0%) | 10/25 (40.0%) | +0.0pp | 17,163 | 30,670 | **+78.7%** |
| **Pooled (50 cells)** | **24/50 (48.0%)** | **24/50 (48.0%)** | **+0.0pp** | **15,569** | **22,870** | **+46.9%** |

### Per-Task Comparison (`k=5` per Tier)

#### `cogito:8b`

| Task | Phase 0 Solved / Tok (it) | R1 Solved / Tok (it) | R2 Solved / Tok (it) | R2 vs Phase 0 Tok | R2 vs R1 Tok |
|---|---:|---:|---:|---:|---:|
| `h3-continuation` | 5/5 · 3,743 (2.0) | *(not run)* | 5/5 · 3,791 (2.0) | **+1.3%** | — |
| `h3-exact-value` | 5/5 · 4,784 (2.4) | *(not run)* | 4/5 · 7,412 (3.6) | **+54.9%** | — |
| `h3-todo-heavy` | 0/5 · 31,103 (8.4) | 0/5 · 12,849 (6.0) | 0/5 · 20,028 (6.8) | **-35.6%** | +55.9% |
| `rw-2` | 0/5 · 19,307 (3.8) | 0/5 · 17,755 (3.6) | 0/5 · 24,516 (4.0) | **+27.0%** | +38.1% |
| `rw-7b` | 0/5 · 26,880 (8.4) | 0/5 · 44,855 (12.2) | **1/5** · 97,604 (19.2) | **+263.1%** | +117.6% |
| **3-task overlap** | **0/15 · 25,763** | **0/15 · 25,153** | **1/15 · 47,383** | **+83.9%** | **+88.4%** |

#### `qwen3:4b`

| Task | Phase 0 Solved / Tok (it) | R1 Solved / Tok (it) | R2 Solved / Tok (it) | R2 vs Phase 0 Tok | R2 vs R1 Tok |
|---|---:|---:|---:|---:|---:|
| `h3-continuation` | 5/5 · 1,262 (1.0) | *(not run)* | 5/5 · 1,305 (1.0) | **+3.4%** | — |
| `h3-exact-value` | 5/5 · 1,389 (1.0) | *(not run)* | 5/5 · 1,439 (1.0) | **+3.6%** | — |
| `h3-todo-heavy` | 4/5 · 14,906 (3.4) | 5/5 · 13,898 (3.0) | 4/5 · 19,056 (3.6) | **+27.8%** | +37.1% |
| `rw-2` | 0/5 · 15,555 (2.0) | 0/5 · 15,990 (2.0) | 0/5 · 16,777 (2.0) | **+7.9%** | +4.9% |
| `rw-7b` | 0/5 · 36,764 (5.0) | 1/5 · 32,366 (4.6) | 0/5 · 36,770 (4.8) | **+0.0%** | +13.6% |
| **3-task overlap** | **4/15 · 22,408** | **6/15 · 20,751** | **4/15 · 24,201** | **+8.0%** | **+16.6%** |

---

## 4. Why `cogito:8b` Token Bloat Did Not Shrink on H3 (Root-Cause Diagnosis)

1. **Append-once tool-result retention increases billed input tokens on long runs (`O(N²)` prompt growth):**
   - Preserving historical tool results unshrunk stabilizes the KV-cache prefix (benefiting cached-token pricing on cloud providers and prefill latency on Ollama), **but** Ollama reports full prompt tokens on every turn without cached-token billing discount.
   - On `cogito:8b|rw-7b`, R2 produced the first `cogito:8b` solve (`run 2`, 14 iters, `53.3k` tok), while `run 1` hit `budget-cap` at `25` iters / `201,774` tok and `runs 3–4` ran `22–26` iters (`95.5k–106.9k` tok). Mean iterations more than doubled (`8.4` Phase 0 → `12.2` R1 → `19.2` R2), driving `+263.1%` billed token growth.
   - Conversely, on `cogito:8b|h3-todo-heavy`, billed tokens dropped **`-35.6%`** vs Phase 0 (`31,103 → 20,028`, with 4/5 runs at `8.2k–11.5k` and 1 outlier `run 2` at `14` iters / `60.4k` with `acc=0.83`).
2. **H3 trivial tasks do not carry a skills catalog or Cortex MCP directory:**
   - R2's Turn-0 slimming targeted compact skills-catalog rendering (`skill-resolver.ts`) and Cortex MCP directory deduplication (`build-cortex-agent.ts`), neither of which is active on standalone H3 tasks.
   - Direct trace comparison on `cogito:8b|h3-continuation` (`run 0`): Turn-0 `promptTokensEstimate` was `1,782` in Phase 0 (`01MAWSEZBW92J2XP2YZADE9D9K.jsonl`) vs `1,808` in R2 (`01MAX7Q0SB034P2TRHVS896JGZ.jsonl`, `+26` tok), and Turn 1 was `1,938` vs `1,939` (`3,743` vs `3,791` billed). The `v0.20 → Phase 0` trivial-task bloat (`1,380 → 3,743`) comes from the standing frame + `input-prefetch` + Turn-0 `recall` schema rather than skills or MCP catalogs.

---

## 5. R2 Attribution Breakdown (`rax:diagnose attribute --all`, 50 Runs)

| Verdict | Reason | Count |
|---|---|---:|
| `not-failed` | `not-failed` | 24 |
| `model` | `model:had-evidence-wrong-output` | 12 |
| `environment` | `environment:run-aborted` | 5 |
| `model` | `model:evidence-not-gathered` | 4 |
| **`harness`** | **`harness:answer-turn-tool-call`** | **2** (`decisive`) |
| `model` | `model:ignored-guidance` | 2 |
| **`harness`** | **`harness:tool-call-dropped`** | **1** (`decisive`) |
| `unattributed` | `unattributed` | 0 |

---

## 6. Recommended Follow-Ups (Next Pass)

1. **Kernel-warden instrument fix (1-line):** Add `metadata: { cause: "append-once-tool-result-budget" }` to `emitGuardFired({ guard: "kv_prefix_stability", outcome: "pass", ... })` in `packages/reasoning/src/kernel/capabilities/reason/think.ts:297-305` so `mechanismActivity()` tracks it (avoiding false `INERT` verdicts).
2. **Next HIL `SELECT` target (`harness:answer-turn-tool-call`, 2 decisive runs on `cogito:8b`):** When the exit gate withholds tools (`toolsShipped: []`) for an answer turn, `cogito:8b` still prints JSON `file-read` tool calls as text (`01MAX84BHSB2005H77N21CRWHK.jsonl`, `01MAX9VRCQ6HM924CAMQCAD0Y9.jsonl`) and the run ends `status=success` with a raw JSON call as the answer.
3. **Token-budget discipline for append-once prefix retention:** Evaluate whether a bounded sliding compaction / summary checkpoint (preserving prefix cache across `K`-turn windows rather than unbounded 25-turn retention) bounds `cogito:8b|rw-7b`'s `201k`-token tail without breaking KV-cache prefix stability.

---

## 7. R2b Surgical Follow-Up (`8c910a6ff`, Ledger Entry `#97`)

**Candidate SHA:** `8c910a6ff` (commits `e1369c72d..8c910a6ff`: `kv_prefix_stability` `metadata.cause`, default-on batched stride-6 `observationMasking` with 12K cloud cache threshold, `toolsWithheld` `provedNative` gating, and broken-tool-exit thinking-only fix)  
**Results JSON:** `wiki/Research/Harness-Reports/2026-12-27-h3-r2-kv-cache-and-prompt/after-hil-r2b.json` (50/50 cells, `remaining=0`, 4 foreground chunks)  
**Traces:** `/home/tylerbuell/.orca/chat-scratch/h3-2026-12-27-dev/after-r2b-traces`  
**Hygiene:** `ollama ps` empty before launch; Cortex dev server (`pid 3695182`) untouched; `~/.reactive-agents/traces/*.jsonl` unchanged (`5747` before → `5747` after, **`0` leaked traces**).  
**Decision Rule (stated before measuring):** Compare R2b against R1 (`verdict.ts --reason harness:evidence-withheld --mechanism kv_prefix_stability`); success requires `FIXED` (`harness:evidence-withheld` `1 → 0`, `kv_prefix_stability` active on overlapping cells clearing R2's false `INERT`, zero new `harness:*` reasons, no resolvable pass-rate regression). Record ledger entry `#97` honestly regardless of verdict, and compare read-only against Phase 0 (50 matched cells) and R2 (50 matched cells).

### 7.1 Official Verdict vs R1 (Ledger Entry `#97`)

```text
SHIFTED · harness:evidence-withheld 1→0 · pass 6/30 → 28/50 (pooled +36pp; accuracy lift +2.2pp, within noise (cogito:8b +8.9pp ±22.6 McNemar +3/-0 p=0.250 | qwen3:4b -4.4pp ±15.3 McNemar +0/-1 p=1.000)); BTpS 114761→41249; timeouts 4→5 · mechanism kv_prefix_stability fired 0/30 → 50/50; new harness reasons: harness:answer-turn-tool-call 0→3
  overlap: reason dropped on [cogito:8b|rw-7b]; mechanism fired on [cogito:8b|h3-continuation, cogito:8b|h3-exact-value, cogito:8b|h3-todo-heavy, cogito:8b|rw-2, cogito:8b|rw-7b, qwen3:4b|h3-continuation, qwen3:4b|h3-exact-value, qwen3:4b|h3-todo-heavy, qwen3:4b|rw-2, qwen3:4b|rw-7b]; shared [cogito:8b|rw-7b]
  activity changed: guard:kv_prefix_stability:pass@append-once-tool-result-budget 0/30→50/50; guard:input-prefetch:redirect 10/30→30/50; guard:tool_call_extracted:warn 7/30→5/50; guard:exit_gate:block 1/30→8/50; guard:tool-gate:block 4/30→1/50; guard:final_turn_thinking:redirect 7/30→17/50
```

- **False `INERT` cleared:** `guard:kv_prefix_stability:pass@append-once-tool-result-budget` registered in **`50/50`** runs (`shared [cogito:8b|rw-7b]`), with `239` `none` / `9` `unknown` tool-surface changes across all 248 LLM calls.
- **Four-fix scorecard:**
  1. `kv_prefix_stability` `metadata.cause`: **fixed** (`0/50` R2 → `50/50` R2b in `mechanismActivity`).
  2. `harness:tool-call-dropped` (broken-tool-exit thinking-only fix): **fixed** (`1` R2 → **`0`** R2b).
  3. `harness:answer-turn-tool-call` (`toolsWithheld` `provedNative` fix): **partially shifted** (`2` R2 → **`3`** R2b). Cleared `cogito:8b|h3-exact-value` (`4/5 → 5/5`), and prevented `cogito:8b|rw-7b` from accepting raw JSON tool calls as `status=success`; however, on `cogito:8b|rw-7b` `run0` (`01MAXDAJR4YSZFR8R3C8SDQFW8`), `run3` (`01MAXEH8KB9SHGFYS1WADA2RK9`), and `run4` (`01MAXF0Z5ECS2X6THPGTVTJ5MG`), `exit-gate` withheld tools (`toolsShipped: []`) on the final `stall_deliverable` / `max_iterations` answer turn, `cogito:8b` printed a JSON tool call as text, `unresolved-tool-call-guard` refused it, and the run ended `status=failure` with no recovery turn (`decisive`).
  4. Default-on batched stride-6 `observationMasking`: **helped `qwen3:4b` and `cogito:8b|rw-2`, but did not cap `cogito:8b|rw-7b` duplicate-guard loops.** `qwen3:4b` dropped **`-12.5%`** vs R2 (`-5.6%` vs Phase 0), and `cogito:8b|rw-2` dropped **`-57.9%`** vs R2 (`-46.5%` vs Phase 0). On `cogito:8b|rw-7b|3` (`260,523` tok), `observationMasking` masked old `file-read` results (`[observation masked: ...]`), but 18 consecutive turns of repeated `file-write`/`shell-execute` calls appended four 426-char duplicate-guard warnings (`+915` tok/iter) that were not masked.

### 7.2 R2b vs Phase 0 (`63e637679`, 50 Matched Cells) & R2 (`38b97b150`, 50 Matched Cells)

- **Read-only `verdict.ts` vs Phase 0 (50 matched cells):** `NO-CHANGE` on `harness:evidence-withheld` (`0→0`, absent in Phase 0) · pass **`24/50 → 28/50`** (`+8pp`; paired accuracy lift `+3.3pp`, within noise: `cogito:8b +5.3pp ±14.2 McNemar +3/-0 p=0.250`, `qwen3:4b +1.3pp ±11.4 McNemar +1/-0 p=1.000`); BTpS `32,436 → 41,249` (`+27.2%`); timeouts `4 → 5`; new harness reason `harness:answer-turn-tool-call 0→3`.
- **Read-only `verdict.ts` vs R2 (50 matched cells):** `REGRESSED` on `harness:answer-turn-tool-call` (`2→3`) · pass **`24/50 → 28/50`** (`+8pp`; paired accuracy lift `+5.0pp`, within noise: `cogito:8b +7.3pp ±12.4 McNemar +4/-1 p=0.375`, `qwen3:4b +2.7pp ±11.2 McNemar +1/-0 p=1.000`); BTpS **`47,645 → 41,249` (`-13.4%`)**; timeouts `5 → 5`; `harness:tool-call-dropped` `1 → 0`.
- **3-task overlap vs R1 (30 cells: `h3-todo-heavy`, `rw-2`, `rw-7b`):** solved rose from `4/30` (Phase 0) / `6/30` (R1) / `5/30` (R2) to **`8/30`** (R2b: `qwen3:4b 5/15`, `cogito:8b 3/15`).

| Tier (25 cells) | Phase 0 | R2 | R2b | R2b vs Phase 0 Tok | R2b vs R2 Tok |
|---|---:|---:|---:|---:|---:|
| `qwen3:4b` | 14/25 · 13,975 | 14/25 · 15,069 | **15/25** · **13,189** | **-5.6%** | **-12.5%** |
| `cogito:8b` | 10/25 · 17,163 | 10/25 · 30,670 | **13/25** · 33,010 | +92.3% | +7.6% |
| **Pooled (50)** | **24/50 · 15,569** | **24/50 · 22,870** | **28/50 · 23,100** | **+48.4%** | **+1.0%** |

| Tier / Task (`k=5`) | Phase 0 Solved / Tok | R1 Solved / Tok | R2 Solved / Tok | R2b Solved / Tok (it) | R2b vs R2 Tok |
|---|---:|---:|---:|---:|---:|
| `cogito:8b` · `h3-continuation` | 5/5 · 3,743 | — | 5/5 · 3,791 | 5/5 · 3,788 (2.0) | -0.1% |
| `cogito:8b` · `h3-exact-value` | 5/5 · 4,784 | — | 4/5 · 7,412 | **5/5** · 7,656 (3.6) | +3.3% |
| `cogito:8b` · `h3-todo-heavy` | 0/5 · 31,103 | 0/5 · 12,849 | 0/5 · 20,028 | **3/5** · 27,587 (7.8) | +37.7% |
| `cogito:8b` · `rw-2` | 0/5 · 19,307 | 0/5 · 17,755 | 0/5 · 24,516 | 0/5 · **10,329** (2.4) | **-57.9%** |
| `cogito:8b` · `rw-7b` | 0/5 · 26,880 | 0/5 · 44,855 | 1/5 · 97,604 | 0/5 · 115,693 (20.6) | +18.5% |
| `qwen3:4b` · `h3-continuation` | 5/5 · 1,262 | — | 5/5 · 1,305 | 5/5 · 1,273 (1.0) | -2.5% |
| `qwen3:4b` · `h3-exact-value` | 5/5 · 1,389 | — | 5/5 · 1,439 | 5/5 · 1,421 (1.0) | -1.3% |
| `qwen3:4b` · `h3-todo-heavy` | 4/5 · 14,906 | 5/5 · 13,898 | 4/5 · 19,056 | **5/5** · **12,287** (3.0) | **-35.5%** |
| `qwen3:4b` · `rw-2` | 0/5 · 15,555 | 0/5 · 15,990 | 0/5 · 16,777 | 0/5 · 15,856 (2.0) | -5.5% |
| `qwen3:4b` · `rw-7b` | 0/5 · 36,764 | 1/5 · 32,366 | 0/5 · 36,770 | 0/5 · 35,106 (4.4) | -4.5% |

### 7.3 R2b Attribution Breakdown (`rax:diagnose attribute --all`, 50 Runs)

`not-failed` **28** · `model:had-evidence-wrong-output` **11** · `environment:run-aborted` **5** · `model:evidence-not-gathered` **3** · **`harness:answer-turn-tool-call` 3 (`decisive`, all `cogito:8b|rw-7b`)** · `harness:evidence-withheld` **0** · `harness:tool-call-dropped` **0** · `unattributed` **0**.

### 7.4 Next HIL `SELECT`

1. **`harness:answer-turn-tool-call` (3 decisive runs, all `cogito:8b|rw-7b`):** Withholding tools on the single terminal answer turn after `stall_deliverable` / `budget_answer_turn` causes `cogito:8b` to print JSON tool calls as text with no recovery turn left.
2. **Duplicate-guard retry loop bounding (`cogito:8b|rw-7b|3`, 260k tok):** 18 repeated identical tool-call turns accumulated unmasked 426-char duplicate-guard warnings (`+915` tok/iter); terminating or compacting repeated duplicate-guard refusals would cut `cogito:8b|rw-7b` token cost sharply.
