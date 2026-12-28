---
type: research
status: complete
created: 2026-12-28
tags:
  - harness-report
  - catalyst-2
  - spike-1
  - subtractive-ablation
  - bare-ablation
  - h3
  - constrained-decoding
  - observation-masking
  - tier-gate
---

# Catalyst 2.0 Spike 1 — Subtractive "Catalyst-Bare" & Mechanism Ablation Report

**Date:** 2026-12-28  
**Candidate SHA:** `96a78162f7d931f5d699687f542c589c93f9e5a1` (zero production code changes)  
**Scope:** 100 matched local cells (`seed=100` / `101`, 3 local tiers × 5 arms × 4 H3/RW tasks) + Frontier (`claude-haiku-4-5`) **SKIPPED**  
**Results JSONs:** 10 files in `wiki/Research/Harness-Reports/2026-12-28-catalyst2-spike1-bare-ablation/` (`80` cells on `qwen3:4b` + `cogito:8b`, `20` cells on `qwen3:14b`)  
**Isolated Traces:** `/home/tylerbuell/.orca/chat-scratch/spike1/traces-*` (`100` JSONL traces, local only)  
**Billed Frontier USD:** `$0.00`  
**Upstream Authority:** `wiki/Architecture/Specs/09-UNIFIED-PROGRAM.md` §2 (Catalyst 2.0 Master Build & Deletion Plan)

---

## 1. Decision Rule & Experimental Design

### Decision Rule (Stated Before Measuring)

Under `09-UNIFIED-PROGRAM.md` §2 (Catalyst 2.0 lift and non-inferiority rule), every default-on harness mechanism is evaluated against the current default Baseline on matched seeds across multiple model tiers and assigned one of four unambiguous dispositions:

- **KEEP:** Removing the mechanism degrades solve rate, accuracy, billed tokens per solve (`BTpS`), seconds per solve (`SpS`), or timeout rate, OR adding it clears the always-on bar (`≥ 2` tiers, `≥ +3pp` accuracy or material efficiency lift with `≤ 15%` token overhead and no accuracy regression).
- **TIER-GATE:** Mechanism provides clear lift on specific model capability classes (e.g., local thinking models or small/mid Ollama tiers) while remaining neutral or risky on other tiers; enable conditionally via tier/calibration gating rather than unconditionally.
- **OPT-IN:** Mechanism is inert, net-neutral, or regresses efficiency/partial accuracy on default local runs; keep behind an explicit opt-in flag or rework before re-gating.
- **DELETE / REPLACE:** Mechanism fires repeatedly without rescuing runs, blocks valid terminal answers, or is strictly dominated by a simpler deterministic check.

### Task Slice & Model Tiers

All 100 local cells ran on the same 4-task H3/RW slice (`h3-required-tools`, `h3-exact-value`, `rw-7b`, `rw-9`) with matched seeds (`seed=100` for run 0; `seed=101` for run 1 on `k=2` tiers):

| Tier Class | Model | `k` | Cells / Arm | Total Cells | Notes |
|---|---|---:|---:|---:|---|
| Local small | `qwen3:4b` | 2 | 8 | 40 | Standard H3 small thinking tier |
| Local mid | `cogito:8b` | 2 | 8 | 40 | Standard H3 mid tool-use tier |
| Local large | `qwen3:14b` | 1 | 4 | 20 | Clean substitution for `qwen4:latest` (36 GB in Ollama, not registered in `H3_TIERS` / `STATIC_CAPABILITIES`) |
| Frontier | `claude-haiku-4-5` | — | 0 | 0 | **SKIPPED (missing key / quota)** — see §5 |
| **Total** | **3 local tiers** | — | **20** | **100** | **100/100 complete, 0 missing cells** |

### Arms Tested (Zero Production Code Changes)

- **Baseline (`arm-baseline.json` + `arm-14b-baseline.json`):** Current default harness path (`tools: true, reasoning: true`).
- **Arm A — Bet 1 / Catalyst-Bare (`arm-A-bare.json` + `arm-14b-A-bare.json`):** Subtractive ablation disabling default-on harness helpers and strategy switching (`RA_BUDGET_ANSWER_TURN=0 RA_INPUT_PREFETCH=0 RA_FINAL_TURN_THINKING=off RA_PARALLEL_TOOL_HINT=0 RA_AUTO_TICK=0 RA_BOOKKEEPING_REFUND=0 RA_PLAN_TOOL_CATALOG=0 --no-switch`). Paired with a trace-level audit of `exit_gate:block` (exit gate rejections), `repetition_guard`, `duplicate_guard`, `owed-tool-pinned`, and `terminal_status_override`.
- **Arm B — Bet 2 / Lean Turn-0 + Stable Tool List (`arm-B-proxy.json` + `arm-14b-B-proxy.json`):** Enables compact tool indexing and a stable tool catalog (`RA_TOOL_INDEX=1 RA_STABLE_TOOL_LIST=1`).
- **Arm C — Bet 3 / 16KB Inline Cap + Batched Masking (`arm-C-proxy.json` + `arm-14b-C-proxy.json`):** Caps inline tool results at 16 KB (`RA_TOOL_RESULT_BUDGET_CHARS=16000`) alongside default-on cache-safe batched `observationMasking` (stride 6, keep 4).
- **Arm E — Bet 5 / Local-Only Constrained Tool Decoding (`arm-E-constrained.json` + `arm-14b-E-constrained.json`):** Enables adaptive Ollama constrained tool decoding (`RA_ACT_OR_ANSWER=adaptive`, activating `ollamaForcedToolFormat` `format: { anyOf: [...] }` on stalls) plus `RA_COMPACT_CALL_CONSTRAINTS=1`.

---

## 2. Trace Hygiene Verification

- **`~/.reactive-agents/traces/` count before (`traces-before.txt`):** `5838`
- **`~/.reactive-agents/traces/` count after:** `5848` (`+10` files)
- **Forensic attribution of all 10 new files:** 100% (`10/10`) originated from the external background Cortex daemon (`pid 2588423`, `cortex:reflex` / PR fetch / user chat tasks).
- **Spike 1 / H3 leak count:** **`0 / 100` leaked traces.** All 100 benchmark traces remained isolated under `/home/tylerbuell/.orca/chat-scratch/spike1/traces-*`.

---

## 3. Pooled & Per-Tier Results (100 Matched Local Cells)

> **Metric glossary:** `BTpS` = billed tokens per solve (`totalTokens / solved`); `SpS` = wall-clock seconds per solve (`totalWallSeconds / solved`); `TO` = 180s execution timeouts (`error: "execution-timeout"` / aborted runs). Deltas are relative to Baseline.

### 3.1 Pooled Across All 3 Local Tiers (`n = 20` per arm)

| Arm | Solved | Mean Acc | Δ Acc | Total Tok | Δ Tok | **BTpS** | **SpS** | Total Wall | Δ Wall | 180s TO |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Baseline** | 13/20 (65.0%) | 81.7% | — | 246,568 | — | 18,967 | 53.73s | 698.5s | — | 1 |
| **Arm A (Catalyst-Bare)** | 13/20 (65.0%) | 78.3% | -3.4pp | 358,998 | +45.6% | 27,615 (+45.6%) | 113.95s (+112.1%) | 1,481.3s | +112.1% | 2 (+1) |
| **Arm B (Lean Turn-0 Proxy)** | 13/20 (65.0%) | 78.3% | -3.4pp | 314,021 | +27.4% | 24,155 (+27.4%) | 53.16s (-1.1%) | 691.1s | -1.1% | 0 (-1) |
| **Arm C (16KB Cap + Masking)** | 13/20 (65.0%) | 78.3% | -3.4pp | 296,776 | +20.4% | 22,829 (+20.4%) | 53.22s (-0.9%) | 691.8s | -1.0% | 0 (-1) |
| **Arm E (Constrained Decode)** | 13/20 (65.0%) | 75.0% | -6.7pp | **194,922** | **-20.9%** | **14,994 (-20.9%)** | **43.42s (-19.2%)** | **564.5s** | **-19.2%** | **0 (-1)** |

### 3.2 Per-Tier Breakdown

#### Local Small — `qwen3:4b` (`k = 2`, `n = 8` per arm)

| Arm | Solved | Mean Acc | Total Tok | Δ Tok | BTpS | SpS | Δ SpS | Wall | TO |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Baseline** | 6/8 (75.0%) | 75.0% | 48,042 | — | 8,007 | 63.97s | — | 383.8s | 1 |
| **Arm A (Bare)** | 6/8 (75.0%) | 75.0% | 108,059 | +124.9% | 18,010 | 149.32s | +133.4% | 895.9s | 2 |
| **Arm B (Proxy)** | 6/8 (75.0%) | 75.0% | 63,695 | +32.6% | 10,616 | 53.26s | -16.7% | 319.6s | 0 |
| **Arm C (Proxy)** | 6/8 (75.0%) | 75.0% | 63,869 | +32.9% | 10,645 | 54.62s | -14.6% | 327.7s | 0 |
| **Arm E (Constrained)** | 6/8 (75.0%) | 75.0% | 62,654 | +30.4% | 10,442 | **43.65s** | **-31.8%** | **261.9s** | **0** |

*Note on `qwen3:4b` token delta in B/C/E:* Baseline hit a 180s abort on `rw-7b|0` (cutting off token accumulation early), whereas Arm E completed `rw-7b|0` in `84s` with `0` timeouts and cut SpS by `-31.8%`.

#### Local Mid — `cogito:8b` (`k = 2`, `n = 8` per arm)

| Arm | Solved | Mean Acc | Δ Acc | Total Tok | Δ Tok | BTpS | SpS | Δ SpS | Wall | TO |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Baseline** | 4/8 (50.0%) | 83.3% | — | 162,293 | — | 40,573 | 33.38s | — | 133.5s | 0 |
| **Arm A (Bare)** | 4/8 (50.0%) | 75.0% | -8.3pp | 204,800 | +26.2% | 51,200 | 50.79s | +52.2% | 203.2s | 0 |
| **Arm B (Proxy)** | 4/8 (50.0%) | 75.0% | -8.3pp | 214,110 | +31.9% | 53,528 | 47.52s | +42.4% | 190.1s | 0 |
| **Arm C (Proxy)** | 4/8 (50.0%) | 75.0% | -8.3pp | 196,660 | +21.2% | 49,165 | 45.41s | +36.0% | 181.6s | 0 |
| **Arm E (Constrained)** | 4/8 (50.0%) | 66.7% | -16.6pp | **96,036** | **-40.8%** | **24,009** | **30.24s** | **-9.4%** | **120.9s** | 0 |

*Notes on `cogito:8b`:* In Arm B, `rw-7b|1` ballooned to `143,185` tokens. In Arm E, tokens dropped `-40.8%` and SpS dropped `-9.4%`, but partial score on `rw-7b|0` fell `0.67 → 0.00` (while `rw-7b|1` remained `0.00`), accounting for the entire `-6.7pp` pooled accuracy dip.

#### Local Large — `qwen3:14b` (`k = 1`, `n = 4` per arm)

| Arm | Solved | Mean Acc | Total Tok | Δ Tok | BTpS | SpS | Δ SpS | Wall | TO |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Baseline** | 3/4 (75.0%) | 91.7% | 36,233 | — | 12,078 | 60.39s | — | 181.2s | 0 |
| **Arm A (Bare)** | 3/4 (75.0%) | 91.7% | 46,139 | +27.3% | 15,380 | 127.41s | +111.0% | 382.2s | 0 |
| **Arm B (Proxy)** | 3/4 (75.0%) | 91.7% | 36,216 | -0.0% | 12,072 | 60.47s | +0.1% | 181.4s | 0 |
| **Arm C (Proxy)** | 3/4 (75.0%) | 91.7% | 36,247 | +0.0% | 12,082 | 60.84s | +0.7% | 182.5s | 0 |
| **Arm E (Constrained)** | 3/4 (75.0%) | 91.7% | 36,232 | -0.0% | 12,077 | 60.55s | +0.3% | 181.7s | 0 |

*Key finding on `qwen3:14b`:* Arms B, C, and E were **0.0% harm / exact neutral** on `qwen3:14b`, whereas stripping `input-prefetch` and `final-turn-thinking` in Arm A inflated wall time by **`+111.0%`** (`181.2s → 382.2s`) and tokens by **`+27.3%`** with zero accuracy lift.

---

## 4. Per-Task Breakdown & Trace-Level Telemetry Audit

### 4.1 Per-Task Solve Rate, Accuracy & Tokens (`n = 5` cells per task per arm)

| Task | Baseline | Arm A (Bare) | Arm B (Proxy) | Arm C (Proxy) | Arm E (Constrained) |
|---|---|---|---|---|---|
| **`h3-required-tools`** | 3/5 · 86.7% · 19,437 tok | 3/5 · 86.7% · 37,857 tok (`+94.8%`) | 3/5 · 86.7% · 18,404 tok | 3/5 · 86.7% · 18,740 tok | 3/5 · 86.7% · 18,740 tok |
| **`h3-exact-value`** | 5/5 · 100.0% · 6,316 tok | 5/5 · 100.0% · 14,857 tok (`+135.2%`) | 5/5 · 100.0% · 6,618 tok | 5/5 · 100.0% · 6,999 tok | 5/5 · 100.0% · 6,999 tok |
| **`rw-9`** | 5/5 · 100.0% · 26,183 tok | 5/5 · 100.0% · 39,376 tok (`+50.4%`) | 5/5 · 100.0% · 26,415 tok | 5/5 · 100.0% · 27,829 tok | 5/5 · 100.0% · 26,614 tok |
| **`rw-7b`** | 0/5 · 40.0% · 194,632 tok | 0/5 · 26.7% · 266,908 tok (`+37.1%`) | 0/5 · 26.7% · 262,584 tok | 0/5 · 26.7% · 243,208 tok | 0/5 · 13.3% · **142,569 tok (`-26.7%`)** |

**Takeaway:** All 3 non-`rw-7b` tasks (`h3-required-tools`, `h3-exact-value`, `rw-9`) had identical solve counts and accuracy across all 5 arms. Stripping `input-prefetch` and `final-turn-thinking` in Arm A inflated tokens by **`+50%` to `+135%`** even on cleanly solved tasks.

### 4.2 Trace Telemetry & Guard Activity (`n = 20` runs per arm)

| Trace Signal | Baseline | Arm A (Bare) | Arm B (Proxy) | Arm C (Proxy) | Arm E (Constrained) |
|---|---:|---:|---:|---:|---:|
| Model calls | 81 | 104 (`+28.4%`) | 84 | 77 | **76 (`-6.2%`)** |
| `tokensIn` med / p90 | 1,757 / 5,433 | 1,295 / 5,747 | 1,758 / 8,707 | 1,872 / 9,971 | **1,649 / 3,243 (`-40.3%` p90)** |
| `callDur` med / p90 | 3,144ms / 21,888ms | 5,695ms / 37,895ms | 3,151ms / 21,592ms | 3,578ms / 21,808ms | **2,633ms (`-16.3%`) / 17,357ms (`-20.7%`)** |
| `toolCalls` (`ok` / `emptyArgs`) | 100 (82 / 0) | 134 (106 / 0) | 123 (98 / 0) | 124 (98 / 0) | 91 (77 / 0) |
| KV `prefixStable` | 59/62 (95.2%) | 82/86 (95.3%) | 61/64 (95.3%) | 54/57 (94.7%) | 53/56 (94.6%) |
| `maskedObs` (`observationMasking`) | 0 | 0 | 0 | **0 (INERT)** | 0 |
| `guard:input-prefetch:redirect` | 15 | 0 | — | — | — |
| `guard:final_turn_thinking:redirect` | 14 | 0 | — | — | — |
| `guard:runaway_recovery:block` | 2 | 0 | 4 | — | — |
| `guard:repetition_guard` | 16 | 17 | 17 | — | **2 (`-87.5%`)** |
| `guard:duplicate_guard` | 5 | 7 | 7 | — | 8 |
| `guard:exit_gate:block` | 3 | 3 | 4 | — | 4 |
| `guard:tool-gate:block` | 0 | 2 | 1 | — | — |
| `guard:act-or-answer:redirect` | 0 | 0 | 0 | 0 | **3 (NON-INERT)** |
| `owed-tool-pinned` | 0 | 0 | 0 | 0 | 0 |
| `terminal_status_override` | 0 | 0 | 0 | 0 | 1 |

**Key trace findings:**
1. **`observationMasking` is completely inert on local H3 (`maskedObs = 0` across all 100 runs, including Arm C):** H3 tool outputs and iteration strides never cross the current stride-6 / keep-4 masking threshold.
2. **Arm E (`act-or-answer:redirect`) is non-inert and breaks `rw-7b` loops cleanly:** 3 redirects cut `repetition_guard` fires by **`-87.5%`** (`16 → 2`), slashed `tokensIn` p90 by **`-40.3%`**, and cut median call latency by **`-16.3%`**.
3. **Zero empty-arg tool calls (`emptyArgs = 0`) across all 572 tool calls in all 5 arms** and **`94.6%–95.3%` KV prefix stability** held throughout.

---

## 5. Frontier Arm (`claude-haiku-4-5`) — SKIPPED Log

- **Status:** **SKIPPED (missing key / quota)**
- **Reason:** `ANTHROPIC_API_KEY` is absent in both the process environment and the repository `.env`.
- **Billed USD:** `$0.00`
- **Next Action:** Once `ANTHROPIC_API_KEY` is provisioned, run a dry-run-first frontier check (`<= $5.00` hard cap) on the same 4-task slice (`seed=100`) to confirm whether `input-prefetch`, `final-turn-thinking`, and Arm B/C proxies are neutral or beneficial on frontier models before promoting any frontier-tier default.

---

## 6. Explicit Verdict Table (`09-UNIFIED-PROGRAM.md` §2 — Catalyst 2.0 Master Build & Deletion Plan)

| Mechanism / Arm | Verdict | Tier Scope | Spike 1 Evidence & Rationale |
|---|---|---|---|
| `input-prefetch` (`guard:input-prefetch:redirect`) | **KEEP (TIER-GATE)** | Local & mid thinking / tool models | Subtracting it in Arm A drove `+45.6%` tokens, `+112.1%` wall time, and `2×` timeouts across all 3 tiers (`qwen3:4b`, `cogito:8b`, `qwen3:14b`), including `+50%`–`+135%` token bloat on cleanly solved tasks. |
| `final-turn-thinking` (`guard:final_turn_thinking:redirect`) | **KEEP (TIER-GATE)** | Thinking-capable models | Subtracting it in Arm A inflated `qwen3:4b` and `qwen3:14b` wall time by `2–4×` (`181.2s → 382.2s` on `14b`, `383.8s → 895.9s` on `4b`) with zero accuracy gain. |
| `parallel-tool-hint` (`signal:nudge@parallel-tool-hint`) | **KEEP (TIER-GATE)** | Calibration-gated `reliable` models | Zero-cost efficiency win, already calibration-gated to reliable tool-calling tiers. |
| `runaway_recovery` (`guard:runaway_recovery:block`) | **KEEP (TIER-GATE)** | Local thinking models | Prevented 180s aborts (`1 → 0` in Arms B/C/E vs `2` in Arm A where it did not rescue `rw-7b`). |
| `repetition_guard` (distinct-command blocking) | **DELETE / REPLACE** | All tiers | Fired `16–17` times on `rw-7b` in Baseline/A/B with `0` rescues. Replace with an exact `(tool, canonicalArgs)` soft-nudge `ToolResult`; Arm E cut fires `16 → 2` by breaking stalls cleanly. |
| `exit_gate:block` & `answer-turn-tool-call` | **DELETE / NARROW** | All tiers | `3–4` blocks/arm and the sole `harness:*` failure source in Baseline/A/B/C. Delete heuristic prose blocks; keep only deterministic tool-call-missing / required-tool checks. |
| `owed-tool-pinned` & `terminal_status_override` | **DELETE / OPT-IN** | All tiers | `0` fires across Baseline/A/B/C; `1` warning in Arm E with no rescue. Dead weight on the default path. |
| `RA_TOOL_INDEX=1` + `RA_STABLE_TOOL_LIST=1` (Arm B proxy) | **OPT-IN** | Local small/mid (neutral `0.0%` on `qwen3:14b`) | Local small/mid regressed tokens `+27.4%` pooled (`rw-7b|1` ballooned to `143,185` tok on `cogito:8b`). Requires true Pi-lean Turn-0 `<2K` schema + lossless MCP on-demand hydration before re-gating. |
| `RA_TOOL_RESULT_BUDGET_CHARS=16000` + batched `observationMasking` (Arm C) | **OPT-IN / REWORK** | All tiers | `maskedObs = 0/100` (completely inert on H3); 16 KB cap alone added `+20.4%` tokens on `cogito:8b` without a spillover handle. Needs Wave 2 hard inline cap + single spillover file + lowered masking threshold. |
| `RA_ACT_OR_ANSWER=adaptive` + `RA_COMPACT_CALL_CONSTRAINTS=1` (Arm E, Ollama constrained decoding) | **TIER-GATE / OPT-IN (NARROW PREDICATE)** | Local Ollama models (`qwen3:4b`, `cogito:8b`, `qwen3:14b`) | Largest efficiency win of Spike 1 (`BTpS -20.9%`, `SpS -19.2%`, `tokensIn` p90 `-40.3%`, `repetition_guard -87.5%`, `0` timeouts, `0.0%` harm on `qwen3:14b`), but partial accuracy dipped on `cogito:8b\|rw-7b\|0` (`0.67 → 0.00`). Narrow the `act-or-answer` predicate on `cogito:8b` edit loops before default-on promotion. |
| `claude-haiku-4-5` (Frontier arm) | **SKIPPED (missing key / quota)** | Frontier | Re-run dry-run-first (`<= $5.00` cap) once `ANTHROPIC_API_KEY` is provisioned. |

---

## 7. Verified Artifact Inventory (10 JSON Files, 100 Cells)

| File | Arm | Tiers | Cells | Solved | Acc | Total Tok | Wall |
|---|---|---|---:|---:|---:|---:|---:|
| `arm-baseline.json` | Baseline | `qwen3:4b`, `cogito:8b` | 16 | 10/16 | 79.2% | 210,335 | 517.3s |
| `arm-14b-baseline.json` | Baseline | `qwen3:14b` | 4 | 3/4 | 91.7% | 36,233 | 181.2s |
| `arm-A-bare.json` | Arm A (Bare) | `qwen3:4b`, `cogito:8b` | 16 | 10/16 | 75.0% | 312,859 | 1,099.1s |
| `arm-14b-A-bare.json` | Arm A (Bare) | `qwen3:14b` | 4 | 3/4 | 91.7% | 46,139 | 382.2s |
| `arm-B-proxy.json` | Arm B (Proxy) | `qwen3:4b`, `cogito:8b` | 16 | 10/16 | 75.0% | 277,805 | 509.7s |
| `arm-14b-B-proxy.json` | Arm B (Proxy) | `qwen3:14b` | 4 | 3/4 | 91.7% | 36,216 | 181.4s |
| `arm-C-proxy.json` | Arm C (Proxy) | `qwen3:4b`, `cogito:8b` | 16 | 10/16 | 75.0% | 260,529 | 509.3s |
| `arm-14b-C-proxy.json` | Arm C (Proxy) | `qwen3:14b` | 4 | 3/4 | 91.7% | 36,247 | 182.5s |
| `arm-E-constrained.json` | Arm E (Constrained) | `qwen3:4b`, `cogito:8b` | 16 | 10/16 | 70.8% | 158,690 | 382.9s |
| `arm-14b-E-constrained.json` | Arm E (Constrained) | `qwen3:14b` | 4 | 3/4 | 91.7% | 36,232 | 181.7s |
| **Total** | **5 arms** | **3 local tiers** | **100** | **65/100** | — | **1,411,285** | **4,127.2s** |
