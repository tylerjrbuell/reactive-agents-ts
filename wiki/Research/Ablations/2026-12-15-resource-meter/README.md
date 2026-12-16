---
type: ablation
status: complete
created: 2026-12-15
tags: [ablation, resource-meter, gh-329, harness, opt-in, underpowered]
---

# Ablation: per-iteration resource meter (GH #329). Verdict: underpowered, stays opt-in

**Question.** Does a short resource meter line in each iteration's request (context % used, iterations left, last-call prompt-cache status; at most 25 tokens; `HarnessConfig.resourceMeter` / `RA_RESOURCE_METER=1`, default off, landed at `f641217a9`) lift completion of multi-step tasks that run under a binding iteration budget?

The mechanism ships opt-in either way. This ablation only decides whether it is ever proposed for default-on.

**Answer.** No lift was resolved on any tier, and the run had too little power to see a 3pp lift. Nothing here supports default-on. The coded gate says UNDERPOWERED. That is not evidence of no effect. The UNDERPOWERED call comes only from qwen3:4b's wall-bound cells; cogito:8b and Haiku gated alone read OPT-IN. Two harm hints are unresolved (see Per-task detail). Keep the meter opt-in. Re-run with more runs only if someone has a reason to expect a larger effect than the 25pp this design could detect.

## Decision rules (written before any live number was read)

Session: `packages/benchmarks/src/sessions/resource-meter-ablation.ts` at `f641217a9`. Arms `ra-meter-off` (base config, meter off) and `ra-meter-on` (same config plus `RA_RESOURCE_METER=1`). Five tasks (`h3-todo-heavy`, `lh-enumerate-audit`, `lh-pipeline-stages`, `lh-debug-green`, `rw-7b`), one iteration cap of 7, 3 runs per cell, seed base 3290 (Ollama tiers pair per run index; Anthropic takes no seed, so Haiku pairs by run index only). Grading is deterministic (hidden-file checks).

- **R1 activation.** An on-arm run whose trace has no `Meter: ` line, or an off-arm run whose trace has one, is void. `run-started.config` must record `resourceMeter: true` on the on arm and `false` on the off arm.
- **R2 binding.** A tier binds if at least 25% of its off-arm runs end with `terminatedBy: max_iterations`. A local tier below 25% in the matrix is void for lift (the budget did not bind, so the meter had nothing to act on). Haiku below 25% becomes a no-harm tier. One pre-matrix cap change to 6 is allowed for a local tier that fails binding in the pilot; that needs a harness-warden session edit, so this ablation reports it instead of making it.
- **R3 headroom.** A tier whose pilot off-arm mean accuracy is 0 or 1 is a no-harm tier only (no room to lift). Read per tier over its 5 pilot runs (1 per task).
- **R4 wall time.** A qwen3:4b pilot run over 165 s on a task drops that task for qwen3:4b (3 runs must fit one 590 s chunk). A timeout gap of 2 or more between arms on a tier makes that tier inconclusive.
- **R5 verdict.** Default-on candidate needs a coded-gate lift of at least 3pp on at least 2 non-void tiers AND billed-token overhead of at most 15% on every tier, local overhead reported too. Otherwise opt-in or reject, as the gate says. Default-on is never decided here; this note gives evidence only.

**Task rule (mission brief).** Lift of at least 3pp AND billed-token overhead of at most 15% on EVERY measured tier, else opt-in or discard.

**Coded gate.** `evaluateLiftGate` under `DEFAULT_LIFT_POLICY` (`packages/benchmarks/src/gate/`), run as `rax eval gate --report merged.json --baseline ra-meter-off --candidate ra-meter-on`. Not written to the improvement ledger here (harness-warden records it).

### How two rules were measured (instrument fixes made during the run, before the gate was read)

- **R1.** Bench traces cut each recorded message at 2000 characters. The meter line is the last line of the harness-status tail, which rides at the end of the last user message. When that message is the long task prompt (iteration 0 and runs that never call a tool), the recorded text ends before the meter line. Two cogito:8b on-arm runs showed no `Meter: ` line for this reason. Proof that the line was still sent: the `standing-frame` section size in `llm-exchange.context` is exactly 30 characters larger on the on arm at iteration 0 in every task (for example 384 vs 414 chars on `lh-pipeline-stages`, 482 vs 512 on `h3-todo-heavy`), and `run-started.config.resourceMeter` is `true`. R1 was therefore checked as: config flag set, and every think call either shows the line or has a recorded message cut at 2000 chars. Under that check, 0 runs are void on any tier. Off-arm runs: 0 meter lines, flag `false`, all tiers.
- **R2.** The trace label `terminatedBy: max_iterations` misses runs that used their last allowed iteration and then ended `end_turn`. The brief names `rax-diagnose cause --all` on off-arm traces as the R2 audit; its `budget-cap` cause counts those runs too. Both counts are given below. The verdict uses the `rax-diagnose` count (the brief's instrument); the strict label count changes no verdict (see the R2 row).

## Instrument check (zero-token, `--provider test --model test`, `h3-todo-heavy`, 1 run per arm)

R1 held on the test provider: the on-arm trace carried `Meter: ctx 4%, 7/7 iters left` through `4/7`, one line per iteration, with `run-started.config.resourceMeter: true`; the off-arm trace had no `Meter: ` line and `resourceMeter: false`.

## Setup as run

- **Build.** Reports carry SHA `e2be4ec3c`. `packages/` is identical to `f641217a9` (`git diff f641217a9 e2be4ec3c -- packages/` is empty; the two later commits, `d295eed91` and `e2be4ec3c`, touch docs only). HEAD was checked before every chunk and did not move during the matrix.
- **Tiers.** qwen3:4b and cogito:8b (Ollama, seeded), claude-haiku-5-5 (Anthropic, unseeded).
- **Chunks.** One foreground `timeout 590` call per (model, task, arm) cell, 3 runs each, merged with `merge-session-reports.ts`: 28 cells, all present. qwen3:4b runs 4 tasks (rw-7b dropped by R4, see Pilot).
- **Host contention.** Twice another agent's `repo ci` (`bun test`) held an Ollama connection; the preflight refused, and I waited for it to exit (never `--allow-contention`). It overlapped one finished chunk (`qwen3-4b / lh-pipeline-stages / off`). Ollama's request log shows 16 `/api/chat` calls in that window, the same as the 16 calls in my traces: the other client only polled `/api/ps` and `/api/tags`, so it did no inference there. The chunk was kept.
- **Re-runs.** `qwen3-4b / lh-debug-green / on` exited 1 (3/3 runs hit the 180 s wall) and was re-run once, as the brief allows. The re-run also timed out 3/3. Attempt 1 is kept in `superseded/`, out of the merge. No other chunk was re-run. The off-arm cells with timeouts exited 0 and were not re-run, because a re-run would hide a timeout R4 counts.

## Pilot (off arm, 1 run per task; before the matrix)

| Tier | Mean accuracy | `max_iterations` | Slowest run | Rules applied |
|---|---|---|---|---|
| qwen3:4b | 0.675 (4 measured of 5) | 0/4 | rw-7b hit the 180 s wall | R4: rw-7b dropped for qwen3:4b. R2 fails in the pilot (runs used 4 to 6 iterations; a cap of 6 would not bind either). R3 passes. |
| cogito:8b | 0.26 | 1/5 | 19 s | R2 borderline (20%), judged in the matrix. R3 passes. |
| claude-haiku-5-5 | 0.86 | 1/5 | 44 s | R2 borderline (20%), judged in the matrix. R3 passes. |

The Haiku pilot also ran the on arm once on rw-7b (the brief's 1-task cost dry run): $0.0027 vs $0.0028 off, so the full Haiku matrix was projected at about $0.20, well under the $5 cap.

## Results per tier (matrix)

Accuracy is the task's partial-credit score (0..1, deterministic checks). "Measured" excludes runs that hit the 180 s wall (the bench scores those inconclusive, not 0). Lift and overhead are the gate's figures. SE is the unpaired standard error of the arm difference over measured runs; MDE80 = 2.8 × SE (the smallest lift this design detects with 80% power at the 95% level).

| | qwen3:4b | cogito:8b | claude-haiku-5-5 |
|---|---|---|---|
| Tasks × runs per cell | 4 × 3 | 5 × 3 | 5 × 3 |
| Runs per arm (measured) | 12 (9) / 12 (9) | 15 (15) / 15 (15) | 15 (15) / 15 (15) |
| Completion (runs solved, all checks pass) off → on, measured runs | 6/9 → 4/9 | 0/15 → 0/15 | 11/15 → 9/15 |
| Mean accuracy off → on (measured runs, pooled) | 0.767 → 0.511 | 0.155 → 0.151 | 0.782 → 0.807 |
| Gate lift | −29.2pp, not meaningful (see note) | −0.4pp | +2.5pp |
| SE / MDE80 | 19.8pp / 55pp | 9.0pp / 25pp | 13.2pp / 37pp |
| Runs per cell the gate needs for 3pp | not computed (tier inconclusive) | 869 | 860 |
| Billed-token overhead | +10.5% | +8.9% | +6.4% |
| Timeouts (180 s wall) off / on | 3 / 3 (+3 in the superseded on attempt) | 0 / 0 | 0 / 0 |
| R2 binding, off arm (`rax-diagnose` budget-cap; strict label) | 0/12; 0/12 | 5/15 = 33%; 3/15 = 20% | 0/15; 0/15 |
| R2 status | void for lift | binds (diagnose count) | no-harm tier |
| Run status non-success off → on | 11% → 33% | 33% → 53% | 20% → 13% |
| Prompt-cache reads | none (Ollama) | none (Ollama) | 0 of 94 matrix calls |

**About the qwen3:4b gate lift.** The tier is INCONCLUSIVE, and `gate.ts` says an inconclusive tier's numeric fields are not meaningful. The printed −29.2pp averages per-task differences and scores the `lh-debug-green / on` cell, which has 0 measured runs, as 0. Measured data only: −25.6pp pooled over measured runs, or −22.2pp as the mean of the three tasks measured in both arms (`h3-todo-heavy` −33.3, `lh-enumerate-audit` −33.3, `lh-pipeline-stages` 0.0). Each is inside its noise band (SE 19.8pp).

**About cogito:8b completion.** cogito:8b solved no run fully in either arm. It is the only tier where the budget bound, so a completion lift could not be seen there; all its movement is partial credit.

`rax-diagnose cause --all` on the off arm (`diagnose-off-arm.txt`): qwen3:4b 6 none, 3 aborted (wall), 2 wrong-answer, 1 wrong-tool-arg; cogito:8b 10 wrong-answer, 5 budget-cap; Haiku 11 none, 3 provider-error, 1 wrong-answer.

### Per-task detail (from `gate-output.txt`)

| Task | qwen3:4b | cogito:8b | Haiku |
|---|---|---|---|
| h3-todo-heavy | −33.3pp (solved 3/3 → 2/3) | −22.2pp | 0.0pp (3/3 → 3/3) |
| lh-enumerate-audit | −33.3pp (3/3 → 2/3) | +28.6pp | −14.3pp (3/3 → 0/3, Fisher p = 0.10) |
| lh-pipeline-stages | 0.0pp (one off run timed out) | 0.0pp | +26.7pp (0/3 → 1/3) |
| lh-debug-green | off 1 measured, on 0 measured | +13.9pp | 0.0pp (3/3 → 3/3) |
| rw-7b | dropped (R4) | −22.2pp | 0.0pp (2/3 → 2/3) |

Every per-task difference sits inside its ±33pp to ±40pp band. Haiku run-paired: 2 gained, 4 lost of 15 pairs (exact McNemar p = 0.69).

**Unresolved harm hints (not evidence, recorded so a later run can test them):**
- Haiku on `lh-enumerate-audit`: all 3 on-arm runs failed the same two checks (`INV-1040 marked valid=true`, `invalid.txt lists exactly the invalid ids, sorted`); all 3 off-arm runs passed them. Same iterations (4) and similar tokens. p = 0.10 at n = 3.
- qwen3:4b: runs with a paged `file-read` (an `offset` or `limit` argument) were off 1/12, on 3/12, and every paged read on this tier failed with `offset must be a positive whole number`. One of them (`lh-enumerate-audit` on, run 1) sent 12 failing paged reads in one iteration, and the required-tool guard ended the run at iteration 2. A context-% line may prompt a small model to page its reads. That idea came after seeing the data and rests on 4 runs; test it before believing it.

## Haiku spend (claude-haiku-5-5, priced from the traces' `llm-exchange.response.costUsd`)

| Phase / arm | Calls | Input tokens | Output tokens | Cache-write tokens | Cache-read tokens | USD |
|---|---|---|---|---|---|---|
| Pilot, off (5 runs) | 20 | 120,951 | 25,067 | 111,094 | 9,781 | 0.0265 |
| Pilot, on (1 run) | 3 | 12,809 | 2,252 | 12,797 | 0 | 0.0027 |
| Matrix, off (15 runs) | 46 | 242,245 | 51,831 | 242,073 | 0 | 0.0562 |
| Matrix, on (15 runs) | 48 | 258,334 | 54,468 | 258,150 | 0 | 0.0595 |
| **Total** | 117 | | | | | **0.1450** |

Every run has `run-cost-finalized.costComplete: true`. Matrix billed tokens: off 294,076, on 312,802.

## Verdicts

- **Coded gate (`rax eval gate`): UNDERPOWERED.** Per tier: cogito:8b BELOW, Haiku BELOW, qwen3:4b INCONCLUSIVE (its wall-bound cells have more than 20% of runs unmeasured). Aggregate +1.0pp at +7.6% billed tokens (conclusive tiers only), PARTIAL. In the gate's words: "too few runs to resolve ≥3pp; this is NOT evidence of no effect". **The UNDERPOWERED decision comes only from qwen3:4b:** `decide()` in `gate.ts` returns `underpowered` when any tier has a paired cell with fewer than `minRuns: 3` measured runs, and only qwen3:4b's cells do (`lh-pipeline-stages` off has 2, `lh-debug-green` has 1 and 0). Every cogito:8b and Haiku cell has 3. More runs will not fix this: those cells hit the 180 s wall, so they need a longer wall or the task dropped for qwen3:4b. Both are session edits for harness-warden.
- **Supplementary gate, cogito:8b and Haiku only (zero tokens, `supplementary/`; does not replace the primary verdict): OPT-IN.** cogito:8b −0.4pp at +8.9%, Haiku +2.5pp at +6.4%, both BELOW: "within the noise floor; no measurable effect (NOT evidence of equivalence)".
- **R5 (session plan): not a default-on candidate.** One tier is non-void for lift (cogito:8b, via the diagnose count), and R5 needs two; that tier's lift is −0.4pp. With the strict label count, no tier is non-void. Billed overhead is at most 15% on every tier (+6.4% to +10.5%).
- **Task rule (≥3pp AND ≤15% overhead on every measured tier): fails on lift.** No tier reaches +3pp (−0.4pp, +2.5pp, qwen3:4b inconclusive; −22.2pp on its tasks measured in both arms). Completion moved the wrong way or not at all (qwen3:4b 6/9 → 4/9, cogito:8b 0/15 → 0/15, Haiku 11/15 → 9/15), all within noise. Overhead passes on every tier. Outcome: opt-in (it already is). Discarding the mechanism is not supported either: no harm was resolved, and the line costs at most 25 tokens per iteration.

**Recommendation.** Keep `resourceMeter` opt-in. Do not propose default-on from this evidence. A useful re-test needs a budget that binds on at least two tiers (this design bound only cogito:8b, and only by the diagnose count), and about 860 runs per cell to resolve 3pp. That price only makes sense if the expected effect is much larger than 3pp.

## Findings for other owners (outside this ablation)

1. **Trace hides the meter (harness-warden, trace instrument).** `llm-exchange.messages[].content` is cut at 2000 chars, so the meter line, the last line of the tail, is invisible exactly when the tail rides on a long task message. Recording the rendered meter text (or the `volatileTail` stage note, which already says `+ meter`) as its own trace field would make R1 checkable without the frame-size workaround.
2. **Prompt cache never hits on Haiku in this harness configuration (llm-provider / kernel owners).** In all 94 matrix calls, about 100% of input tokens were written to the cache (`cacheCreationTokensIn` ≈ `tokensIn`) and 0 were read, on both arms. The system prompt and tool surface prefix hash is stable across calls, so the miss likely comes from where the cache breakpoint sits (on the last message, which the volatile tail edits each iteration). Cache writes cost 1.25× input, so caching currently raises Haiku cost. The meter's cache field therefore reads `cache miss` on every Haiku iteration that has it (33 lines, no `hit`). Not diagnosed further here.
3. **Haiku runs out of output tokens (llm-provider / kernel owners).** 5 Haiku runs on `lh-pipeline-stages` (3 off, 2 on) failed with `Anthropic stream ended with stop_reason=max_tokens and no content` at `maxTokens: 2000`.
4. **qwen3:4b paged reads always fail (tools owner).** Every `file-read` call with `offset` or `limit` on this tier failed with `offset must be a positive whole number`, and 12 such calls in one iteration tripped the required-tool guard.
5. **Gate CLI prints a lift for an inconclusive tier (benchmarks owner).** `rax eval gate` shows qwen3:4b at −29.2pp, which counts a cell with 0 measured runs as score 0 (`metricScore(...) ?? 0` in `gate.ts`). The code documents that an inconclusive tier's numbers are not meaningful, and the aggregate excludes the tier, but the printed row invites misreading. Printing `n/a` for an inconclusive tier's lift would be safer.
6. **Contention preflight and other agents' CI (tooling).** Other agents' `repo ci` live-model tests hold an Ollama connection for minutes. The preflight correctly refuses, but the bench then waits on unrelated work.

## Limits

- n = 3 runs per cell; MDE80 is 25pp (cogito:8b) to 55pp (qwen3:4b). A real 3pp to 10pp effect is invisible here.
- The budget barely bound: qwen3:4b and Haiku never hit it in the off arm, so on those tiers the meter's iterations-left field had little to act on.
- qwen3:4b on `lh-debug-green` is wall-bound (about 49 s per call at 7 iterations), so 6 of its 24 matrix runs are unmeasured; rw-7b was dropped for this tier.
- Meter fields tested: context % and iterations left; cache status on Haiku only (always `miss`). The bench sets no token budget and no framework time limit, so tokens-left and time-left never appeared.
- `contextPct` reads slightly low (estimated tokens; the line showed 1% to 3% on Haiku's window and 2% to 19% on the 32k local windows, so context pressure was never high on these tasks).
- Haiku is unseeded: its arms pair by run index only, so its paired statistics are nominal.
- The pilot runs are not part of the merged report.

## Artifacts (this directory)

- `merged.json`: merged session report (28 cells), the gate's input.
- `chunks/`: the 28 per-cell chunk reports (`<model>__<task>__<arm>.json`).
- `gate-output.txt`: `rax eval gate` output (primary verdict).
- `supplementary/`: cogito:8b + Haiku re-merge and its gate output (zero-token; supplementary only).
- `pilot/`: pilot reports (off arm per tier, plus the Haiku on-arm dry run).
- `superseded/`: the first `qwen3-4b / lh-debug-green / on` attempt (3/3 at the wall), replaced by its one re-run.
- `audit.py`, `audit-matrix.txt`, `audit-pilot.txt`: per-run audit joined to traces by `traceId` (R1, terminal label, iterations, timeouts, billed tokens, cache, USD). Re-run: `python3 -I audit.py traces-matrix chunks/*.json`.
- `diagnose-off-arm.txt`: `rax-diagnose cause --all` per tier on the off-arm traces.
- `traces-matrix/`, `traces-pilot/`: raw JSONL traces (10 MB), kept local and gitignored (`.gitignore`: `wiki/Research/Ablations/**/traces-*/`).
