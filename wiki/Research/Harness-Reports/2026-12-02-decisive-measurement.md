---
type: harness-report
status: complete
created: 2026-12-02
tags: [measurement, fork-replay, counterfactual, verdict, attribution, power, h3, discriminating-suite]
---

# Decisive measurement: fork-replay counterfactual (M1), verdict overlap (M2), discriminating suite and power (M3)

Program: `wiki/Planning/Implementation-Plans/2026-12-02-harness-leverage-spike-program.md`, tracks M1-M3. Only measuring instruments changed (`packages/benchmarks`, `packages/trace`, `packages/replay`). No framework (`reasoning`, `runtime`, `tools`, `llm-provider`, `core`) source changed.

## Answers

1. **M1. Fork-replay works and is cheap.** A recorded H3 run can be rebuilt with its recorded model calls replayed, then run live (seeded) from any model call, with one mechanism toggled.
   - On the release-head corpus, 108 of 110 full replays reproduced every request and the graded outcome exactly. They used no decode, at about 1 s per run.
   - All 5 control forks (mechanism on, live from the activation) reproduced the original run.
   - The limit is the toggles, not the replay. The framework exposes no per-mechanism off-switch for guards or for single controller decisions. The only builder toggle available, "reactive controller off", also moves the kernel's stall threshold. So every off-fork changed the run before the decision under test fired. Five framework hooks are named below (not built).
2. **M2. `verdict.ts` now credits a drop only where the fix acted.** FIXED or IMPROVED needs at least one (tier, task) cell where the target reason dropped and the mechanism fired in an after-run. Otherwise the decision is `unattributed-change`, recorded as `inert` in the ledger. Re-reading the release-head comparison turns both misplaced FIXED credits (ledger entries 88-89) into `UNATTRIBUTED-CHANGE`.
3. **M3. The suite spends most of its runs on saturated tasks.**
   - Per tier, only 1-3 of the 12 H3 tasks fall in the 20-80% solve band. 5 tasks are saturated on every tier.
   - The minimum detectable effect at k=5 is about 20pp unpaired and about 13pp seeded-paired.
   - A mechanism that fires on 5% of runs cannot be resolved by any whole-suite A/B at k ≤ 10. Fork-replay measures it per activation instead.

## M2: verdict attribution overlap (implemented)

- **Change:** `packages/benchmarks/src/h3/verdict.ts`. `attributionOverlap()` lists:
  - the cells where the target reason's run count fell;
  - the cells with an after-run in which the `--mechanism` fragment fired;
  - their intersection.
- **Decision rules:**
  - FIXED and IMPROVED now need a non-empty intersection. Otherwise the decision is `unattributed-change`.
  - A run with no `--mechanism` also reads `unattributed-change`. The skill already says "Always pass `--mechanism`".
  - Removal mode and baseline mode are unchanged.
- **Output:** the rationale prints an `overlap:` line. The JSON carries `overlap`.
- **Ledger:** `packages/benchmarks/src/ledger.ts` gains the `unattributed-change` decision and records it as `inert`.
- **Pin:** `packages/benchmarks/tests/h3-verdict.test.ts`, describe "compareTargeted — attribution overlap". It has 4 tests: the release-head rw-6 vs h3-todo-heavy case, a matching fire that stays FIXED, the no-mechanism case, and the ledger status. The existing FIXED and IMPROVED tests now name a mechanism that fired.

Re-read of the release-head comparison (cogito:8b, v0.19-final → HEAD):

```
UNATTRIBUTED-CHANGE · harness:false-veto 1→0 · ... · mechanism @tool-artifact fired 0/60 → 2/60 ...
  overlap: reason dropped on [cogito:8b|rw-6]; mechanism fired on [cogito:8b|h3-todo-heavy]; shared [none] (no shared cell: the drop is not credited to the fix)
UNATTRIBUTED-CHANGE · harness:premature-stop 1→0 · ... · mechanism @untried-route fired 0/60 → 1/60 ...
  overlap: reason dropped on [cogito:8b|h3-todo-heavy]; mechanism fired on [cogito:8b|rw-7]; shared [none] (no shared cell: the drop is not credited to the fix)
```

Both match the hand analysis in `2026-12-02-h3-release-head/README.md`, "Fix verdicts".

## M1: fork-replay counterfactual

### Route chosen: (b) recorded prefix, live suffix, through the public replay seam

- **Option (a), resume from a checkpoint with a config override, was not needed.** No framework change was required.
- **The seam is `.withReplayLLM(layer)`.** It replaces the base LLMService for the whole runtime, and the observable wrapper still records the fork's own trace.
- **New tool: `packages/benchmarks/src/fork/`.**
  - `prefix-replay-llm.ts`: the recorded-prefix / live-suffix LLMService.
  - `fork-replay.ts`: the CLI.
- **Bench seam: `packages/benchmarks/src/build-hooks.ts`.** It adds one optional `BenchmarkSession.buildHooks.configure(builder)` step, run last before `build()` inside the run's seeded scope.
  - It is absent on every normal session, so existing arms build the same.
  - It is not a runner toggle: `run-internal.ts` only calls the hook. The fork CLI is what calls `withReplayLLM` and the toggle.
- **A fork reuses the bench path.** It calls `runSession` with the same task definitions, `H3_VARIANT`, tier, seed, seeded work dir and grading. Only the LLM layer and the toggle differ.
  - Model calls `0..i-1` (`complete`/`stream`) are answered from the trace.
  - Prefix `completeStructured` calls (planner, classifier) replay their recorded JSON through the request's own schema.
  - From call `i` on, the live provider answers with the run's seed.
- **Fidelity is measured on every fork.** Each prefix request is matched by request key (system prompt + messages, through the replay package's `exchangeKey`, plus the tool names sent).
  - A miss stops replay and goes live from that call (`prefixDivergedAt`).
  - `firstDivergence` compares the fork's requests with the original run's, order-insensitively.
- **Usage:**
  ```
  bun run packages/benchmarks/src/fork/fork-replay.ts --results <h3 results.json> --cell '<tier>|<task>|<run>' \
    (--activation <activity-key fragment> | --fork-at <n>) --arm on|off [--toggle ri-controller-off] \
    --out <abs forks.json> --trace-root <abs dir>
  ```
  - `--activation` finds the first event whose activity keys (the new per-event `eventActivityKeys` in `packages/trace/src/activity.ts`, same rules as `mechanismActivity`) contain the fragment. The fork point is the number of model calls before that event.
  - Env-flag toggles go on the command line of the off arm. Run one arm per process.

### Fidelity: full-prefix replay over the release-head corpus

Every cell was forked at its last recorded call (arm on), so the whole run replays and nothing decodes unless the rebuilt harness diverges. Script: `scripts/replay-all.sh`. Results: `full-replay-final.json`.

| | count |
|---|---|
| cells (release-head `results-main.json`, both tiers, k=5; `rw-9` excluded, see limits) | 110 |
| every request and the graded outcome identical to the original | **108** |
| diverged: recording cut by the 180 s cell cap (qwen3:4b rw-7 runs 1 and 2; the replay is not wall-clock bound, so it ran past where the original was killed) | 2 |
| model calls replayed | 437 |
| structured prefix calls replayed (planner, classifier) | 20 of 20 |
| prefix responses replayed without their thinking (the trace keeps a preview only) | 143 calls in 50 cells, all reproduced |
| prefix responses cut at the 8,000-character record cap | 12, all reproduced |
| wall time per zero-decode replay | about 1 s per process (`/usr/bin/time`: 1.04 s, 394 MB peak) |

The sweep found three fidelity faults in the replay layers. Each one first looked like harness nondeterminism. All three were fixed and pinned (`packages/benchmarks/tests/fork-replay.test.ts`):

1. **Stop reason dropped on the stream path.** `content_complete` carried no `stopReason`, so a recorded `max_tokens` truncation replayed as `end_turn`, and the kernel took another path (cogito:8b h3-required-tools run 0 stopped 3 calls early). The same omission was in `packages/replay/src/replay-llm-layer.ts`. That file is the golden replay lane, and it is fixed there too.
2. **Tool-call ids repeated across model calls.** Replayed ids were `fork_0`, `fork_1` on every call. The kernel pairs an observation with its action by call id, so the duplicate guard's "Already done" note named the wrong outstanding file. All 5 cogito:8b h3-todo-heavy replays and rw-7 run 0 diverged exactly at their `duplicate_guard` activation.
   - Ids are now unique per run, as a live provider's are (`ollama-tc-<ms>-<i>`).
   - The same bug was in `packages/replay` (`replay_<i>`) and is fixed there.
3. **Structured planner call sent live, and positional matching under concurrency.**
   - The plan comes from a `completeStructured` call. Its seeded live decode did not reproduce on qwen3:4b rw-3 run 1 (a different plan, a relative instead of an absolute path).
   - Parallel plan steps are recorded in completion order, not send order.
   - Prefix calls now match by request key within the prefix, and structured calls replay from the trace.
   - With both fixes, all 10 h3-plan-only replays and all 10 rw-3 replays are exact. Read: the "plan step order varies between identical runs" note in the act-or-answer ablation is at least partly the planner's structured decode, not only step scheduling.

### Activation forks (cogito:8b, release-head traces)

Toggle `ri-controller-off`: `withReactiveIntelligence({ controller: { earlyStop: false, contextCompression: false, strategySwitch: false } })`. This removes the reactive controller layer. It is the finest builder-level toggle for a controller decision (see hooks). Results: `forks-activations.json`.

| run | activation (first event) | fork at call | original | on (control) | off |
|---|---|---|---|---|---|
| rw-7 r4 | `decision:tool-failure-redirect` (nudge) | 9 of 11 | acc 0.67, fail | **identical** (2 live calls matched) | acc 0.67, fail; diverged at call 8 |
| rw-7 r3 | `decision:tool-failure-redirect` (nudge) | 12 of 15 | acc 0.67, fail | **identical** (3 live calls matched) | **acc 0.00**, fail; diverged at call 4; ended after 6 calls |
| rw-7 r1 | `decision:tool-failure-redirect@untried-route` | 14 of 16 | acc 0.67, fail | **identical** (2 live calls matched) | acc 0.67, fail; diverged at call 11 |
| h3-todo-heavy r4 | `decision:early-stop` | 17 of 17 | acc 0.50, fail | identical (pure replay) | **acc 1.00, solved**; diverged at call 4 |
| h3-todo-heavy r1 | `decision:early-stop` | 15 of 15 | acc 1.00, solved | identical (pure replay) | acc 1.00, solved; diverged at call 4 |

- **Fidelity: 5 of 5 control forks reproduce the original.** The three tool-failure-redirect controls ran 2-3 live seeded calls after the fork point, and every live request matched the original.
  - The two early-stop activations fire after the last model call, so their controls are pure replay.
- **The off arm is not a single-mechanism toggle.** Every off fork diverged before its activation: 3 of 5 at call 4, where the run diverged first.
  - Cause: the kernel sets its stall threshold to 4 when a reactive controller is present and 2 when it is absent (`packages/reasoning/src/kernel/loop/turn-guard-operations.ts:520-525`).
  - With the controller, h3-todo-heavy gets the generic `loop_guidance` redirect ("Loop detected: you are repeating the same tool calls...") at call 4.
  - Without it, `stall_deliverable` and the exit gate fire instead, with the specific list ("Not finished yet. Still outstanding: write the file ./out-2.txt ...").
  - So these forks measure "controller removed (stall threshold 4 → 2)", not "this early-stop or redirect decision removed".
- **Read (one sample each, not a verdict):**
  - The off arm rescued h3-todo-heavy r4 (0.50 → 1.00, solved).
  - It hurt rw-7 r3 (0.67 → 0.00: the earlier stall stop ended a run that was still fixing files).
  - It left 3 runs unchanged.
  - The rescue happened in the same run where the specific outstanding-work guidance replaced the generic loop guidance. This is a candidate for S2/S3 (the RI-present stall threshold delays the specific guidance), to be tested with a per-mechanism hook.
- **Cost per activation:** about 3-10 s wall on cogito:8b for an on/off pair (0-10 live calls each), plus about 1 s process start. A full H3 tier takes about 12 nine-minute passes. One activation costs about 1/1000 of that.

### Limits

- **Same local date only.** The system prompt renders `new Date()`, so a fork on another day differs from call 0. The CLI refuses unless `--allow-date-mismatch` is passed (hook H4).
- **`rw-9` never pairs.** Its prompt embeds a per-run random port (`startFlakyPriceServer`, `port: 0`, `packages/benchmarks/src/run-internal.ts:459`). Proposal (bench, owner call, between runs): a port derived from the seed.
- **Recordings cut by the cell cap** replay past the cut (2 of 110). Fork only completed recordings.
- **Live suffix fidelity depends on seeded determinism.**
  - It is shown on cogito:8b: 3 forks, 7 live calls, all identical.
  - qwen3:14b is not decode-deterministic under a seed (act-or-answer ablation: 10 of 38 pairs). On that tier, run each fork arm at 2-3 seeds and read the on arm's own spread as noise.
- **Thinking is replayed only when the trace holds all of it.** The trace keeps a preview (`packages/reasoning/src/kernel/utils/diagnostics.ts:654`). It made no difference on this corpus, but a run whose kernel reads thinking (empty-content rescue) could diverge.
- **Tools run live in the prefix.** That is correct for the deterministic file tools H3 uses. Network tools (web search) would need tool replay. The replay package's tool layer erases the tool surface (`replay-agent.ts` header), so that is not usable yet.

### Framework hooks needed (named, not built; dispatch to the owning wardens)

| # | Hook | Anchor | Why |
|---|---|---|---|
| H1 | Per-guard off-switch (e.g. `harness.disabledGuards: string[]`, read where act builds the guard chain) | `packages/reasoning/src/kernel/capabilities/act/guard.ts:803` (`defaultGuards`), used at `packages/reasoning/src/kernel/capabilities/act/act.ts:530` and `:749` | `duplicate_guard` (7 activations at the release head), `repetition_guard` and the others cannot be toggled, so they cannot be forked or ablated. |
| H2 | Thread the RI `controller` config into the kernel: write `meta.entropy.controllerConfig`, and add a flag for the tool-failure redirect | reader `packages/reasoning/src/kernel/capabilities/reflect/reactive-observer.ts:267`; field with no writer `packages/reasoning/src/kernel/state/kernel-entropy-meta.ts:17`; unconditional evaluator `packages/reactive-intelligence/src/controller/controller-service.ts:43`; layer gate `packages/reactive-intelligence/src/runtime.ts:92` | **Also a user-facing config defect:** `.withReactiveIntelligence({ controller: { earlyStop: false } })` with the default `strategySwitch: true` does not turn early-stop off. The kernel always evaluates with `earlyStop: true`. |
| H3 | Decouple the stall threshold from controller presence (explicit config, or the same threshold either way) | `packages/reasoning/src/kernel/loop/turn-guard-operations.ts:520-525` | Removing the controller changes kernel guidance from call 4. No controller toggle can isolate one decision until this is decoupled. |
| H4 | Pinned clock for the environment block (date) | `packages/reasoning/src/context/context-engine.ts:60` | Forks (and seeded A/Bs) across days. |
| H5 (optional) | Record full `response.thinking` under a trace flag | `packages/reasoning/src/kernel/utils/diagnostics.ts:654` | Exact replay of thinking-model runs that read thinking. |

## M3: discriminating suite and power

Script: `scripts/discrimination.ts`. Output: `discrimination.txt`.

- Inputs are v0.20-era default-arm H3 files, scorer v3:
  - release head (qwen3:4b, cogito:8b k=5; qwen3:14b k=3);
  - v0.20 head (k=5);
  - act-or-answer `off` arms (cogito:8b, gemma4:e4b, qwen3:14b, k=3).
- gemini-2.5-flash comes from the 2026-11-19 substrate wave (k=5 × 2, older harness). It is context only.

### Discrimination per tier (solved / n, band; mean graded accuracy in brackets)

| task | qwen3:4b | cogito:8b | qwen3:14b | gemma4:e4b | gemini-2.5-flash |
|---|---|---|---|---|---|
| ab-trap-4 | 10/10 sat | 13/13 sat | 6/6 sat | 3/3 sat | 10/10 sat |
| ab-trap-5 | 10/10 sat | 13/13 sat | 6/6 sat | 3/3 sat | 10/10 sat |
| h3-continuation | 10/10 sat | 13/13 sat | 6/6 sat | 3/3 sat | 10/10 sat |
| h3-exact-value | 10/10 sat | 13/13 sat | 6/6 sat | 3/3 sat | 10/10 sat |
| h3-plan-only | 9/10 sat | 0/13 floor (0.73) | 6/6 sat | 2/3 **disc** | 0/10 floor (0.83) |
| h3-required-tools | 9/9 sat | 0/13 floor (0.62) | 1/6 floor (0.72) | 3/3 sat | 10/10 sat |
| h3-todo-heavy | 10/10 sat | 6/13 **disc** (0.58) | 6/6 sat | 3/3 sat | 10/10 sat |
| rw-2 | 0/10 floor (0.43) | 0/13 floor (0.41) | 1/7 floor (0.57) | 0/3 floor (0.72) | 0/10 floor (0.63) |
| rw-3 | 2/10 **disc** (0.80) | 1/13 floor (0.77) | 4/6 **disc** (0.94) | 1/3 **disc** (0.89) | 6/10 **disc** (0.90) |
| rw-6 | 2/10 **disc** (0.50) | 4/13 **disc** (0.63) | 0/6 floor (0.08) | 3/3 sat | 7/10 **disc** (0.85) |
| rw-7 | 3/4 **disc** (0.92) | 0/13 floor (0.41) | 5/6 sat | 3/3 sat | 9/9 sat |
| rw-9 | 10/10 sat | 10/13 **disc** (0.80) | 5/6 sat | 3/3 sat | 10/10 sat |
| **discriminating tasks** | **3** | **3** | **1** | **2** | **2** |

- Four tasks are saturated on every tier: ab-trap-4, ab-trap-5, h3-continuation, h3-exact-value. rw-9 is saturated on every tier except cogito:8b (77%).
  - They add almost no pass-rate signal. They do add tokens and wall time.
  - They do add one thing: they are the no-harm check. A capable path must keep them at 100%.
- rw-2 is at the floor on every tier. Graded accuracy still varies (0.41-0.72), so it discriminates on accuracy, not on solve.
- For the 8-14B target class there are 3 discriminating tasks on cogito:8b, 1 on qwen3:14b and 2 on gemma4:e4b (n=3, weak).

### Power (minimum detectable effect, pp of solve rate; alpha 0.05 two-sided, power 0.8; 12 tasks)

| tier | k | pairs N | MDE unpaired | MDE seeded-paired | sign-test floor (no noise pairs) |
|---|---|---|---|---|---|
| qwen3:4b | 3 / 5 / 10 | 36 / 60 / 120 | 29.2 / 19.7 / 12.0 | 21.8 / 13.1 / 6.5 | 16.7 / 10.0 / 5.0 |
| cogito:8b | 3 / 5 / 10 | 36 / 60 / 120 | 30.3 / 20.6 / 12.7 | 21.8 / 13.1 / 6.5 | 16.7 / 10.0 / 5.0 |
| qwen3:14b | 3 / 5 / 10 | 36 / 60 / 120 | 30.8 / 21.0 / 12.9 | 26.3 / 17.2 / 10.1 | 16.7 / 10.0 / 5.0 |
| gemma4:e4b | 3 / 5 / 10 | 36 / 60 / 120 | 27.6 / 18.4 / 11.0 | 21.8 / 13.1 / 6.5 | 16.7 / 10.0 / 5.0 |

**Method**

- McNemar normal approximation: delta = 2.80 × sqrt((d0 + delta) / N).
- d0 is the chance discordance per pair:
  - **Unpaired:** mean over tasks of 2p(1−p), from the table above (0.07-0.13).
  - **Seeded:**
    - 0 where seeded pairs were identical (A/A 12/12 on qwen3:4b and cogito:8b).
    - 0 on gemma4:e4b, where the seeded act-or-answer A/B differed on 0/36 outcomes.
    - 2/37 on qwen3:14b: the outcome discordance of the seeded A/B, mechanism included, so an upper bound.
- The sign-test floor is the exact limit with zero noise pairs: 6 same-direction flips are needed for p < 0.05. So the floor is 6/N.

**What this means**

- **Seeding buys about 7pp at k=5 on deterministic tiers.** It cannot beat the 6-flip floor.
- **A mechanism's lift is capped by its fire rate.** A mechanism that fires on f of N runs can flip at most f·N pairs.
  - At the release head (120 runs, 60 per tier), the redirect and early-stop mechanisms fired in 1-7 runs each:
    - `duplicate_guard:redirect` 7, `loop_guidance:redirect` 6;
    - `ri-early-stop`, `pending_batch`, `dispatcher_early_stop` 5 each;
    - tool-failure redirect 3, RI early-stop 2.
  - Only the always-on terminal and status guards fire more often.
  - None of these can produce 6 flips in one tier at k=5. **No whole-suite A/B at k ≤ 10 can resolve a mechanism that fires in under ~5% of runs, however it is paired.**
  - That is the program's observed "inert or within noise" pattern, explained by arithmetic.
- **Dilution by saturated tasks.** The gate's paired-by-task estimator averages per-task lift over all 12 tasks. A mechanism that moves 2 tasks is diluted 6×. Dropping the 5-9 saturated tasks per tier from the lift mean raises the measured lift 2.5-4× for the same absolute effect, without changing the noise those tasks never had.

### Proposals (not implemented; tasks and gate are out of scope for this mission)

1. **Lift math on discriminating tasks only. Saturated tasks become a no-harm check.**
   - Per tier, classify each task on the baseline arm (floor < 20%, saturated > 80%).
   - Compute the lift mean over the discriminating and floor-by-solve tasks, on graded accuracy.
   - Saturated tasks enter a separate rule: any drop below 100% on a capable tier is a veto. This is the "never hinder a capable tier" rule made mechanical.
   - Gate change (`packages/benchmarks/src/gate/gate.ts`, `pairedLift` input, around line 290): add a `liftTasks` filter derived from the baseline, plus a `noHarmTasks` veto. The existing per-task Holm-Fisher regression veto stays.
2. **Mechanism evidence from forks, not from whole-suite A/B.**
   - For each mechanism, enumerate its activations across all recorded corpora (H3, bench, user traces).
   - Fork each one on and off. Record its rescue rate and harm rate, each with a Wilson interval.
   - Ceiling = fire rate × rescue rate × failing share, now measured rather than guessed.
   - Promotion needs a rescue rate with a lower bound above the harm rate, on ≥ 2 tiers.
   - This needs hooks H1-H3 to toggle anything beyond the controller as a whole.
3. **Bundle-by-failure-class gate beside the per-mechanism gate.**
   - Group mechanisms by the attribution reason they target (`packages/trace` attribution: e.g. `model:had-evidence-wrong-output`, `harness:premature-stop`, `harness:evidence-truncated`).
   - Gate the bundle with the class's discriminating tasks as the lift set, seeded-paired.
   - Keep the bundle only if it clears the gate. Credit each member by its fork rescue rate. Stacked small gains become visible at the bundle level; per-member forks keep attribution honest.
   - Gate change: a `bundle` decision kind with a member list and a class-to-tasks map.
4. **Candidate tasks for the 8-14B band.** Pilot each at k=5 on cogito:8b and qwen3:14b before freezing. Keep a task only if it lands at 20-80% on both.

| failure class | candidate task shape | why it should discriminate |
|---|---|---|
| `model:had-evidence-wrong-output` (top reason on all tiers) | Copy 3-4 exact values from a long tool result (a 40-row table lookup), then do one computed field | rw-2 is at the floor because of a red herring. A lookup-plus-one-step task isolates evidence-to-answer copying. |
| `harness:premature-stop` / tool-route recovery | A tool fails with an error that names the right route (a shell command sent to a JS runner, with the fix in the error) | rw-7 has this shape: qwen3:4b 75%, cogito:8b 0%. A smaller version gives a mid-band task for 8B. |
| many-item completion (todo / ledger) | h3-todo-heavy with 10-12 items instead of 6 | Saturated on qwen3:14b and gemma at 6 items, 46% on cogito:8b. More items should pull 14B into the band. |
| `harness:evidence-truncated` | One CSV just over the 32k-tier tool-result budget, with the answer in the tail | Directly tests the curator budget (`curator-decisions.ts:60`), the open SELECT candidate. |
| required-tools quota | h3-required-tools with two required writes | Floor on cogito:8b and qwen3:14b, saturated elsewhere: needs an easier variant for the 8-14B band. |

## Files

- `full-replay-final.json`: 110 full-prefix replay records (fidelity sweep, final code).
- `forks-activations.json`: 10 activation forks (5 on, 5 off).
- `discrimination.txt`: M3 tables.
- `cells-release-head.tsv`, `cells-final.tsv`: sweep inputs.
- `scripts/`:
  - `activations.ts`: per-run first activation and fork point.
  - `cells.ts`: cell list with call counts.
  - `replay-all.sh`: chunked full-replay sweep, under 180 s per chunk.
  - `diverge-diff.ts`: what differs at the first divergent call.
  - `discrimination.ts`: M3.
  - `relativize-forks.ts`: repo-relative trace paths.
- Traces (gitignored, local): `packages/benchmarks/benchmark-traces/fork-full-replay-final/`, `fork-activations/`.

Code changed:

- `packages/benchmarks/src/h3/verdict.ts` and `src/ledger.ts` (M2).
- `packages/benchmarks/src/fork/{prefix-replay-llm,fork-replay}.ts`, `src/build-hooks.ts`, and the hook plumbing in `src/types.ts`, `src/runner.ts`, `src/run-internal.ts` (M1).
- `packages/trace/src/activity.ts`: `eventActivityKeys`, exported.
- `packages/replay/src/replay-llm-layer.ts`: stop reason, unique tool-call ids.
- Tests:
  - `packages/benchmarks/tests/h3-verdict.test.ts` (+4)
  - `packages/benchmarks/tests/fork-replay.test.ts` (new, 8)
  - `packages/trace/tests/attribution.test.ts` (+1)
- `bun run repo verify` passes on `packages/benchmarks` (755 tests), `packages/trace` and `packages/replay`. `bun run repo check --changed` passes 18/18.
