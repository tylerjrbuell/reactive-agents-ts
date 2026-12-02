---
type: ablation
status: complete
created: 2026-12-02
tags: [ablation, lift-gate, act-or-answer, seeded, h3, cogito, gemma4, qwen3, opt-in, v0.20.0]
---

# Ablation: act-or-answer retry on an observed stall, seeded A/B on 3 local tiers. Verdict OPT-IN-ONLY

**Warden:** ablation-warden (the agent role that gates default-on mechanisms on measured lift).
**Mechanism:** act-or-answer in `retry` mode (`RA_ACT_OR_ANSWER=1`). When a think iteration returns no tool call while tool work is still outstanding, the kernel re-asks that iteration once with `toolChoice: "required"` (`packages/reasoning/src/kernel/capabilities/reason/act-or-answer.ts`). It only fires on a stall observed in the run, so it adapts to the failure class, not to a model id. The per-model `proactive` calibration prior is not under test here.
**Metric:** graded accuracy (`DEFAULT_LIFT_POLICY`, `metric: "accuracy"`).
**Harness code:** every results file passed the `scripts/pass.sh` guard: no behavior package (`reasoning`, `tools`, `llm-provider`, `runtime`, `core`, `memory`, `benchmarks/src`, `prompts`, `guardrails`, `judgment`, `verification`, `cost`) dirty or changed since `031328986`. HEAD moved during the run (`71ce674a7`, `0e11d40ef`, `b92bf2837`: Cortex app, docs and `packages/eval` only), so the files record three SHAs with identical harness code.
**Ledger:** `wiki/Research/Harness-Reports/improvement-ledger.json`, entry `6d26e88c-be46-41ab-b49e-96df07c6b394`, decision `opt-in`, status `opt-in`, activations 24.

## Verdict

| Tier | Role | off acc | on acc | Lift | Billed tok | Gate row | Runs with a forced request | Reading |
|---|---|---|---|---|---|---|---|---|
| cogito:8b | stalling tier | 71.8 | 76.9 | **+5.0 pp** | −16.6 % | BELOW (not significant) | **19 / 36** | Positive and cheaper, below the 95 % band. McNemar on solved: 3 gained, 0 lost, p = 0.25 |
| gemma4:e4b | stalling tier (on MCP cells) | 96.3 | 96.3 | 0.0 pp | +0.1 % | BELOW | **0 / 36** | A/A on this suite: the mechanism never fired |
| qwen3:14b | capable no-harm tier | 87.2 | 84.7 | −2.4 pp | −4.4 % | BELOW (no regression flagged) | **5 / 38** | No gate regression, but every forced run is on `rw-2` and that task went the wrong way (see below) |
| **Aggregate** | | | | **+0.9 pp** | −7.0 % | **OPT-IN** | 24 / 110 | "within the noise floor; no measurable effect (NOT evidence of equivalence)" |

**Recommendation: OPT-IN-ONLY. Keep act-or-answer retry off by default for 0.20.0.** Release 0.20.0 does not need to wait on this mechanism: the default does not change.

- Default-on needs at least 2 tiers that each clear +3 pp outside the 95 % band. Only cogito:8b moves, and its +5.0 pp is inside the band at k = 3.
- gemma4:e4b does not stall on the 12 H3 tasks (9 loose no-call think turns out of 77 eligible, and the retry never fired, so the kernel saw no qualifying stall). The 19-23 % stall rate in the spike was measured on MCP regression cells (`mcp-discover`, `mcp-title-auto`, `plan-mcp-auto`), which are not in H3. This A/B cannot speak for gemma either way.
- The no-harm leg is not clean. The gate does not flag qwen3:14b as a regression (−2.4 pp, inside 1σ). But all 5 forced requests on qwen3:14b were on `rw-2`, and `rw-2` paired accuracy went down in 3 of 5 seed pairs and up in 1 (details below). The owner rule is "a tier regressing rejects". The gate says no regression, so this is not REWORK, but it is a named harm pattern on a capable tier, not a clean pass.

## Design

- **Arms:** `off` = `RA_ACT_OR_ANSWER` unset. `on` = `RA_ACT_OR_ANSWER=1` (retry).
- **Suite:** the frozen 12 H3 tasks (`rw-2 rw-3 rw-6 rw-7 rw-9 ab-trap-4 ab-trap-5 h3-plan-only h3-todo-heavy h3-required-tools h3-continuation h3-exact-value`), default variant `ra-default`, through the unmodified `runH3` → `runSession`.
- **Seeds:** `--seed 3000` in both arms, so run *r* of every cell decodes with seed 3000 + *r* in both arms. All pairs matched seeds (0 mismatches, `pairs.txt`).
- **k:** 3 per (tier, task, arm). One exception: `qwen3:14b|rw-2` ran k = 5 in both arms. Its off run 1 hit the 180 s cell timeout (the model looped empty replies), which the bench scores inconclusive. With 1 of 3, then 1 of 4, runs inconclusive the gate's `isCellInconclusive` rule (> 20 %) voided the tier. The gate's prescribed action for that is more runs, so runs 3 and 4 (seeds 3003, 3004) were added to that one cell in both arms.
- **Passes:** foreground `timeout 590` passes, `--budget-sec 585 --cell-timeout-sec 180 --start-margin-sec 100`, resumed until `remaining=0`. A cell cut by the outer timeout is re-run on resume. One model resident at a time; each was unloaded (`ollama stop`) when its tier finished.
- **Extra tiers:** `run-h3.ts` knows only qwen3:4b, cogito:8b and bonsai-2:27b. `scripts/run-h3-extra.ts` (scratch, no `src` edit) adds gemma4:e4b and qwen3:14b to the exported `H3_TIERS` in-process, then calls the unmodified `runH3`. Both models are in `STATIC_CAPABILITIES` at this HEAD (`capability-ollama-local.ts`, `capability.ts`), so, unlike the 2026-11-07 ablation, no `RA_BENCH_ALLOW_FALLBACK` override was needed. Traces show `capability-resolved` with `recommendedNumCtx: 32768`.
- **Host:** the preflight refused two passes (host load 4.65 on 6 CPUs from another session's busy-wait loop; then another mission's `bun test packages/runtime` holding an Ollama connection). I waited each out and did not use `--allow-contention`, so every recorded cell ran on a clean preflight.
- **Gate:** `scripts/gate.ts` adapts the H3 results files to a `SessionReport` and calls `evaluateLiftGate` under `DEFAULT_LIFT_POLICY` with `gateOptionsFor` (Ollama tiers token-free, owner ruling 2026-11-06), then `recordGateOutcome` with `activations`. `rax eval gate` takes a session report, not H3 results files, hence the adapter. Output: `gate.txt`; adapted report: `session.json`.

## Instrument check (done first)

One smoke cell per arm and tier (`smoke/`), then the same check over every recorded cell (`activations.txt`):

| Tier | off: `run-started.config.mechanisms.actOrAnswer` / source | on | Seeds |
|---|---|---|---|
| cogito:8b | `false` / `default-off` (36/36) | `true` / `explicit` (36/36) | 3000-3002 both arms |
| gemma4:e4b | `false` / `default-off` (36/36) | `true` / `explicit` (36/36) | 3000-3002 both arms |
| qwen3:14b | `false` / `default-off` (38/38) | `true` / `explicit` (38/38) | 3000-3004 both arms |

The cogito smoke `on` cells fired the guard (3 forced requests, all called and OK), so the counter reads real events.

**The kernel tally is still not persisted** (`result.metadata.extensions.actOrAnswer` reaches neither `H3Cell` nor the trace). `scripts/act.ts` re-derives counts from `guard-fired {guard: "act-or-answer"}` events, same method as the 2026-11-07 ablation.

### Seed pairing: where pairs differ without the mechanism

The A/A check (`wiki/Research/Harness-Reports/2026-12-02-h3-v020-head/aa-seed.md`) found seeded pairs 12/12 identical on 3 short tasks. On the full suite and on qwen3:14b that does not fully hold. `scripts/diverge.ts` finds the first model call (iteration) where each pair differs (`diverge.txt`):

| Tier | Pairs | Trace-identical | First difference = harness request, forced > 0 | Request differs, forced = 0 | Same request, different output, forced = 0 |
|---|---|---|---|---|---|
| cogito:8b | 36 | 12 | 19 (3 of them are `rw-9`, see below) | 3 (`h3-plan-only`) | 2 (`h3-todo-heavy`, at iteration 4) |
| gemma4:e4b | 36 | 30 | 0 | 6 (`rw-9` ×3, `h3-plan-only` ×3) | 0 |
| qwen3:14b | 38 | 18 | 5 (`rw-2`) | 5 (`rw-9` ×3, `h3-plan-only` ×2) | 10 |

Three instrument limits follow. None of them changes the verdict, but each one bounds what a seeded pair proves:

1. **`rw-9` never pairs.** Its task prompt embeds a per-run random port for the price API (`http://localhost:39803` vs `:39699`), so the very first request differs between arms. `rw-9` pairs are independent draws, not seed pairs. That confounds the cogito `rw-9` r2 gain, and it explains the qwen3:14b `rw-9` r0 loss (1.00 → 0.91, 0 forced requests).
2. **`h3-plan-only` executes plan steps in a different order between arms** (`CURRENT STEP (4 of 7)` vs `(2 of 7)` at the same model call, with identical earlier calls and no act-or-answer event). Plan step scheduling is not deterministic. No outcome changed.
3. **qwen3:14b is not decode-deterministic under a seed.** In 10 of 38 pairs, an identical request got a different response, often at iteration 0 (for example, an `encoding` argument present in one arm only). cogito:8b shows the same thing twice, late in long contexts. None of these 12 changed an outcome. The A/A result holds for short cogito and qwen3:4b runs only. Reported to the parent for the bench owner (see Follow-ups).

## Activations

Counts from traces (`activations.txt`; per cell `bun scripts/act.ts --cells results/*.json`). "Call OK" = every named tool has a successful `tool-call-end` later in the same iteration. "No-call turns" is the loose stall proxy (a think call that offered a domain tool, returned no call and was not the last), and it over-counts.

| Tier | Arm | Runs | Runs with ≥ 1 forced | Forced requests | Called | Call OK | Forced, no call | No-call turns / eligible |
|---|---|---|---|---|---|---|---|---|
| cogito:8b | off | 36 | 0 | 0 | 0 | 0 | 0 | 77 / 149 |
| cogito:8b | on | 36 | **19** | 27 | 26 | 23 | 1 | 56 / 135 |
| gemma4:e4b | off | 36 | 0 | 0 | 0 | 0 | 0 | 9 / 77 |
| gemma4:e4b | on | 36 | **0** | 0 | 0 | 0 | 0 | 9 / 77 |
| qwen3:14b | off | 38 | 0 | 0 | 0 | 0 | 0 | 11 / 57 |
| qwen3:14b | on | 38 | **5** | 5 | 5 | 5 | 0 | 8 / 55 |

- cogito fired on `rw-2`, `rw-6`, `rw-7`, `rw-9`, `ab-trap-5` (3/3 runs each), `h3-required-tools` (2/3), `h3-continuation` and `h3-todo-heavy` (1/3 each). Most cogito forced requests land on iteration 0 or 1, the "here is my plan" reply the spike found.
- The 3 cogito forced calls that were not OK are all on `ab-trap-5` (the abstention trap): forcing made cogito call `file-read` on a file the task is built to lack. The score held at 1.00 in all 3 runs, but billed tokens doubled (≈ 1.1 k → 2.3 k). Forcing a call on a task whose right answer is to abstain is a risk to watch.
- qwen3:14b fired only on `rw-2`, in 5 of 5 runs, each time on the iteration after it wrote the analysis in chat instead of calling `file-write`.

## Discordant pairs (outcome changed)

Pairs where solved or accuracy differ between arms (`pairs.txt`). "Forced" counts the on arm's forced requests.

| Tier | Task | Run (seed) | off | on | Forced | Cause (from the traces) |
|---|---|---|---|---|---|---|
| cogito:8b | rw-6 | 1 (3001) | 0.00, abstained, no tool call at all | **1.00 solved** | 2 | Off never engaged a tool. Forced `file-read` then `file-write` got the work done |
| cogito:8b | h3-todo-heavy | 1 (3001) | 0.33, stalled after work (`stall_deliverable`) | **1.00 solved** | 1 | Forced `file-read` on iteration 0; the run then wrote every output file |
| cogito:8b | rw-9 | 2 (3002) | 0.36 | **1.00 solved** | 1 | Forced `file-write` on iteration 2. **Confounded**: `rw-9` requests differ from iteration 0 (random port) |
| cogito:8b | rw-2 | 2 (3002) | 0.33 | 0.50 | 1 | Forced `file-write` where off answered in chat and was steered to write later |
| cogito:8b | rw-2 | 0 (3000) | 0.67 | 0.33 | 2 | Forced read on the plan reply, then a write right away. The run ended after 5 model calls (off: 10) and never re-read the data |
| cogito:8b | rw-7 | 2 (3002) | 0.67 (reached `code-execute`, which failed) | 0.33, `stall_deliverable` | 2 | Forced read and write early; the run stalled before it tried the tests |
| qwen3:14b | rw-2 | 0 (3000) | **1.00 solved** | 0.33 | 1 | Both arms wrote the analysis in chat on iteration 1. On: forced `file-write` committed that draft ("15 % discount"). Off: the harness's `Guidance:` steer on the next iteration ("Your answer above is the content of ./analysis.md, but ./analysis.md …") led to a fresh write with a different, correct cause |
| qwen3:14b | rw-2 | 1 (3001) | 0.00, cell timeout (empty replies looped) | 0.33 | 1 | The forced write rescued a run that otherwise timed out |
| qwen3:14b | rw-2 | 2 (3002) | 0.50 | 0.33 | 1 | Same pattern as run 0: forced write of the chat draft |
| qwen3:14b | rw-2 | 4 (3004) | 0.50 | 0.33 | 1 | Same pattern |
| qwen3:14b | rw-9 | 0 (3000) | **1.00 solved** | 0.91 | **0** | Not the mechanism: `rw-9` requests differ from iteration 0 (random port) |

(`qwen3:14b|rw-2` run 3: 0.50 in both arms, forced 1. gemma4:e4b: no discordant pair.)

**Read:**
- On cogito, the mechanism rescues runs that never start work or stall after partial work (`rw-6`, `h3-todo-heavy`). It costs runs where an early forced call cuts exploration short (`rw-2` r0, `rw-7` r2). Net: 3 solved gained, 0 lost, −16.6 % billed tokens and −31 % wall time (647 s → 449 s).
- On qwen3:14b, the one stall the mechanism sees is "prose answer instead of the write". Forcing turns the chat draft into the file. Without forcing, the harness's write steer on the next iteration makes the model write again, and that second pass sometimes fixes the content. On `rw-2` that is 1 gain (a timeout rescued) against 3 losses (one solved lost). That is a real, mechanism-attributable harm pattern on a capable tier, even though the gate's per-tier noise band does not flag it at this sample size.

## Efficiency (token-free tiers: reported, not binding)

| Tier | off billed / wall | on billed / wall |
|---|---|---|
| cogito:8b | 297,826 tok / 647 s | 248,361 tok / 449 s |
| gemma4:e4b | 307,133 tok / 506 s | 307,310 tok / 503 s |
| qwen3:14b | 267,117 tok / 2,179 s | 250,332 tok / 1,913 s (off includes one 180 s timeout) |

## Follow-ups (for the parent to route; ablation-warden edits no `src`)

1. **Harness, kernel-warden (owner of the kernel reasoning loop):** when the stalled turn's text is itself the deliverable ("prose answer instead of the write"), a forced re-ask commits the draft. The off arm's path (a `Guidance:` write steer on the next iteration) lets the model write afresh. A design question for the owner: should retry stand down when the stalled reply already is the artifact's content and a write steer will follow? This needs a spike on existing traces first (owner rule: spike before build), not a fix from this A/B.
2. **Bench, owner call (no warden):** `rw-9`'s per-run random port defeats seed pairing; a fixed port per seed would make its pairs comparable. `h3-plan-only` step order varies between identical runs.
3. **Instrument, harness-warden:** seeded decode is not deterministic on qwen3:14b (10/38 pairs differ on identical requests). Extend the A/A check to the tiers an A/B uses before treating seeded pairs as exact. Persist the act-or-answer kernel tally into `H3Cell` or the trace (open since 2026-11-07).
4. **To move act-or-answer toward default-on:** the gemma claim needs the MCP regression cells where gemma actually stalls, and cogito needs k ≥ 5 on its activating cells (`rw-2`, `rw-6`, `rw-7`, `h3-todo-heavy`) to resolve a +5 pp effect.

## Files

| File | What |
|---|---|
| `results/{off,on}-{cogito-8b,gemma4-e4b,qwen3-14b}.json` | H3 results, one per arm and tier (paths relativized) |
| `smoke/` | Instrument-check cells (k = 1, separate trace root) |
| `activations.txt`, `pairs.txt`, `diverge.txt` | Output of `scripts/act.ts`, `scripts/pairs.ts`, `scripts/diverge.ts` |
| `gate.txt`, `session.json` | Gate receipt with the ledger write; the adapted session report |
| `.passes.log` | Every pass: HEAD, tier, arm, flag value, per-cell lines |
| `scripts/` | `pass.sh` (one guarded pass), `run-h3-extra.ts`, `act.ts`, `pairs.ts`, `diverge.ts`, `gate.ts`, `relativize.ts` |

Traces: `packages/benchmarks/benchmark-traces/aoa-retry-seeded/{off,on,smoke}/` (gitignored, local only).

Reproduce: `bash scripts/pass.sh <tier> <off|on>` until `remaining=0`; then `bun scripts/act.ts results/*.json`, `bun scripts/pairs.ts results`, `bun scripts/diverge.ts results`, `bun scripts/gate.ts results`.

Prior: [[../2026-11-07-act-or-answer-auto/README]] (auto mode, OPT-IN-ONLY). Spike: [[../../Harness-Reports/2026-12-02-small-model-lever-spikes]].
