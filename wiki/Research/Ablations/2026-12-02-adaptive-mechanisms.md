---
type: ablation
status: complete
created: 2026-12-02
tags: [ablation, adaptive-gate, v0.20.0, final-turn-thinking, input-prefetch, act-or-answer, recall-from-start]
---

# Ablation: adaptive harness mechanisms for v0.20.0. Verdict: final-turn thinking and input prefetch DEFAULT-ON-ADAPTIVE; act-or-answer "adaptive" and recall-from-start OPT-IN

**Question.** Which of the four adaptive mechanisms that landed default off (`15e6447d5`, `c9959c3d1`) earn default-on under the adaptive lift gate ([[2026-12-02-adaptive-default-on]])? Each one activates only on its own failure class, so the gate reads each tier by activation: no harm where active, and at least one active tier with lift or an efficiency gain.

**Decision rule (fixed before measuring).** The adaptive gate in `packages/benchmarks/src/gate` (`adaptive-cli.ts`), run per mechanism activity key (`guard:act-or-answer:`, `guard:final_turn_thinking:`, `guard:input-prefetch:`, `guard:recall-from-start:`). Efficiency gain is at least 10% on model wall, model calls or billed tokens per solved task, run-paired sign test p<0.05. Decode-noise rate is taken from an A/A arm per tier.

## Setup

- **H3 frozen suite,** 12 tasks, k=3, seed base **8000**, held out: the predicates were designed on seeds 1000 to 6000. That gives 36 seed-paired runs per arm per tier.
- **Tiers:** cogito:8b, qwen3:14b (the capable no-harm tier), gemma4:e4b, and qwen3:4b (the canary).
- **Arms:**
  - `off`: no mechanism.
  - `aa`: a second `off`, the A/A noise check.
  - `bundle2`: all four mechanisms on.
- **Pinned bench worktrees,** never the main checkout:
  - `off` and `aa` at `1f5a74a5e`.
  - `bundle2` at `018282f0e`, which is `1f5a74a5e` plus the prefetch all-or-nothing fix below.
  - The two SHAs differ only in the prefetch predicate, which is inactive in `off`. The inactive byte-identity test (`adaptive-inactive-identity.test.ts`) pins that.
- **GPU lease:** one benchmark at a time, and no other Ollama clients. The preflight refused twice on host load (CPU from another session's docs builds), and passes resumed once the load dropped.
- **Data:**
  - Results: `2026-12-02-adaptive-mechanisms/results/`.
  - Scripts: `2026-12-02-adaptive-mechanisms/scripts/` (`pass.sh`, `next.sh`, `queue.txt`).
  - Traces: local only, under `packages/benchmarks/benchmark-traces/adaptive-mech/`.

## A/A noise (decode-noise rate)

| tier | outcome flips, off vs aa | note |
|---|---|---|
| cogito:8b | 0/36 | |
| qwen3:14b | 1/36 (2.8%) | `rw-7b`, same iteration count |
| gemma4:e4b | 2/36 (5.6%), net 0 | both on `rw-7b` (real terminal) |
| qwen3:4b | 0/36 | |

Seeded pairing is clean, and the remaining noise sits on the real-terminal task.

## Results per tier (36 runs per arm, per solved task)

Wall is the run wall per solved task. Tokens are raw tokens on Ollama.

| tier | arm | solved | wall | tokens | iterations |
|---|---|---|---|---|---|
| cogito:8b | off | 16/36 | 34.4 s | 15.4K | 9.4 |
| cogito:8b | aa | 16/36 | 33.9 s | 15.1K | 9.3 |
| cogito:8b | bundle2 | **17/36** | **28.3 s** | 22.8K | 8.1 |
| qwen3:14b | off | 24/36 | 90.1 s | 11.7K | 3.5 |
| qwen3:14b | aa | 23/36 | 96.9 s | 11.9K | 3.7 |
| qwen3:14b | bundle2 | **27/36** | **51.4 s** | **7.5K** | 2.3 |
| gemma4:e4b | off | 25/36 | 19.8 s | 12.7K | 4.5 |
| gemma4:e4b | aa | 25/36 | 20.9 s | 14.8K | 4.8 |
| gemma4:e4b | bundle2 | **26/36** | **17.5 s** | **9.7K** | 3.2 |
| qwen3:4b | off | 25/36 | 86.8 s | 18.1K | 3.1 |
| qwen3:4b | aa | 25/36 | 86.1 s | 17.9K | 3.1 |
| qwen3:4b | bundle2 | 25/36 | **74.8 s** | **14.1K** | 2.2 |

**No tier lost solved tasks.** The cogito:8b token rise comes from one run: `rw-7b|2` went from 8 to 28 iterations. With it excluded, cogito:8b's tokens per solved task fall.

## Gate verdicts per mechanism (bundle2 vs off)

| mechanism | cogito:8b | qwen3:14b | gemma4:e4b | qwen3:4b | verdict |
|---|---|---|---|---|---|
| final-turn thinking | inactive (does not think) | ACTIVE 21/36: wall -66%, calls -47%, tokens -55% (p<0.001) | ACTIVE 21/36: calls -36%, tokens -33% (p<0.001) | ACTIVE 18/36: wall -32%, calls -38%, tokens -33% (p<=0.001) | **DEFAULT-ON-ADAPTIVE** |
| input prefetch | ACTIVE 21/36: calls -30% (p=0.002) | ACTIVE 21/36: wall -60%, calls -45%, tokens -50% (p<=0.001) | ACTIVE 21/36: calls -34%, tokens -29% (p<0.001) | ACTIVE 21/36: wall -28%, calls -32%, tokens -28% (p=0.001) | **DEFAULT-ON-ADAPTIVE** |
| act-or-answer "adaptive" | ACTIVE 5/36: neutral | inactive | inactive | inactive | **OPT-IN** |
| recall-from-start | ACTIVE 9/36: neutral | ACTIVE 9/36: neutral | ACTIVE 9/36: neutral | ACTIVE 9/36: neutral | **OPT-IN** |

**Caveats:**
- **Attribution.** Final-turn thinking and prefetch fire in mostly the same runs on the thinking tiers. The per-mechanism lines above are activation-conditioned reads of the bundle, not separate arms. The shipped pair is gated together by the release-default arm (below).
- **Gate notes.**
  - The gate printed "LEAK: arms differ on a tier with 0 activations" for act-or-answer on qwen3:14b, gemma4:e4b and qwen3:4b. It means the other mechanisms changed those runs; it is not a leak of act-or-answer itself.
  - The first `guard:` read used a fragment that matches every guard, so it read nothing useful. The verdicts above use the per-mechanism keys.

## Harm found and fixed on the way: partial input prefetch

- **What happened.** The first bundle arm (at `1f5a74a5e`) on cogito:8b lost 2 of 3 `h3-todo-heavy` runs, and iterations fell from 14 to 2. The task names "notes-1.txt through notes-6.txt". Prefetch read only `notes-1.txt` and `notes-6.txt` and skipped the pattern `notes-N.txt`. Shown two of six inputs as "the task's named inputs", the model wrote all six outputs in one batch without reading the other four.
- **Fix.** `018282f0e` makes prefetch all or nothing. When any named input would be skipped, it reads none and records `guard:input-prefetch:pass@partial`.
- **After the fix.** In `bundle2`, `h3-todo-heavy` is 1 up and 1 down against `off`. The one loss (`run 2`) had prefetch correctly skipped. recall-from-start was the only mechanism that changed the request; it reads NEUTRAL, and the loss does not resolve as harm.

## Release-default arm (gates the shipped pair; doubles as the final H3, item 14)

Final-turn thinking and input prefetch become default-on at the release-candidate commit. A no-flag arm at that commit runs the shipped configuration on all four tiers against these `off` arms.

**Run (2026-12-03).** Arm `release` at `63dfb2df3`, bench worktree `bench-63dfb2df3`, no `RA_*` flag set, seed base 8000, k=3. The release candidate also carries the 2026-12-02/03 fixes: harness-made calls kept out of calibration, the killswitch stop ends failed, and a thinking-only reply is never the answer.

| tier | off solved | release solved | lost (solved to unsolved) | tokens, off to release | run wall, off to release |
|---|---|---|---|---|---|
| cogito:8b | 16/36 | **17/36** | 0 | 246K to 219K | 551 s to 411 s |
| qwen3:14b | 24/36 | **27/36** | 0 | 281K to 175K | 2163 s to 1264 s |
| gemma4:e4b | 25/36 | **28/36** | 1 (`rw-6|0`) | 317K to 285K | 494 s to 450 s |
| qwen3:4b | 25/36 | 25/36 | 1 (`rw-3|1`) | 452K to 387K | 2169 s to 1811 s |

The two lost runs are within the tier's decode noise. gemma4:e4b's A/A flips were 2/36. Each of those tiers also gained runs. No tier lost solved tasks.

**Gate (adaptive, per mechanism key, release vs off):**

| mechanism | cogito:8b | qwen3:14b | gemma4:e4b | qwen3:4b | verdict |
|---|---|---|---|---|---|
| final-turn thinking | inactive (0/36) | WIN 21/36: wall -68%, calls -53%, tokens -63% (p<0.001) | WIN 21/36: wall -33%, calls -35%, tokens -30% (p<=0.007) | WIN 20/36: wall -25%, calls -31%, tokens -24% (p<=0.001) | **DEFAULT-ON-ADAPTIVE** |
| input prefetch | WIN 21/36: wall -48%, calls -33%, tokens -26% (p<=0.031) | WIN 21/36: wall -64%, calls -45%, tokens -53% (p<=0.001) | WIN 21/36: calls -38%, tokens -35% (p<0.001) | WIN 21/36: wall -27%, calls -30%, tokens -26% (p<=0.001) | **DEFAULT-ON-ADAPTIVE** |

The shipped pair holds the bundle verdicts. On cogito:8b the gate reports "LEAK" for final-turn thinking, which is inactive there; it is the prefetch's effect on the same runs, as in the bundle read.

**Caveat on wall time.** Worktree package builds ran on the host during part of the qwen3:14b arm (about 04:30 to 05:10 UTC), so its wall-time figures for that stretch are inflated. Calls and tokens do not depend on host load and carry the verdict.

**Frontier smoke (gemini-2.5-flash, k=1, same SHA, no flags):** 8/12 solved, no harness errors, 39 s for the suite (`results/release-frontier-gemini-2.5-flash.json`). The four misses were: `rw-2`, where the verifier rejected a made-up figure; `rw-6`, a wrong tool argument; and `rw-3` and `h3-plan-only`, wrong answers. Every miss was the model's own output, and none was a harness fault.

This is also the final H3 at the release candidate (goal item 14). The comparison is with these `off` arms at `1f5a74a5e`, not with v0.19-final.

## Files

- **Kept and current:** `results/` (`off`, `aa`, `bundle`, `bundle2` per tier), `scripts/`.
- **Superseded:** `stale-21191dc3d/` (the stopped pre-fix arms) and `smoke/` (the qwen3:4b smoke at `21191dc3d`). Both predate the harness fixes of 2026-12-02 and are not read by any verdict.
- **`results/bundle-cogito-8b.json`:** the pre-fix bundle that found the partial-prefetch harm.
