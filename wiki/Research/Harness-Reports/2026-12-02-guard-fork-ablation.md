---
type: harness-report
status: complete
created: 2026-12-02
tags: [fork-replay, counterfactual, guards, reactive-controller, stall, no-harm, ablation, cogito, gemma4, qwen3]
---

# Guard fork ablation: what each default-on guard does at the moment it fires

**Question.** For each default-on guard and reactive-controller decision: when it acts in a recorded run, does switching
it off at that point make the run better or worse? The method is a seeded fork-replay. The recorded prefix is replayed,
and the run goes live from the model call where the mechanism acted. There are two arms per activation:

- **ON (control):** the mechanism is on, as recorded.
- **OFF:** only that mechanism is switched off.

Both arms pin the recorded prompt date and stall threshold.

**Short answer.** No mechanism reaches a statistically clear keep or delete verdict.

- **The corpus is too small.** It holds 48 activations over 290 runs, and only 20 of the ON controls reproduce their
  recording at HEAD.
- **The evidence that exists points one way.** No guard harmed a run. The only "harm" is grading noise on two
  fabricated answers. Removing `duplicate_guard`, `repetition_guard` or stall handling costs 2.5k-64k extra billed
  tokens per activation in most pairs.
- **Two findings matter more than the rates:**
  1. **The tool-failure redirect is mostly never heard.** The controller dispatches its nudge, but a later kernel
     recovery steer overwrites it in the same guidance slot. The nudge reached a model request in **3 of 17** ON forks,
     so 14 of 17 activations had no possible effect. Its text ("stop retrying that call") is also contradicted by the
     steer that replaces it ("Retry file-read ... Do not finalize yet").
  2. **The RI early stop acted only after the last model call** (2 of 2 activations, at the iteration cap). Switching
     it off changed nothing: ON and OFF made identical requests and got identical grades.

## Verdicts

Rates are over strict pairs, where the ON control reproduced the recording (see Fidelity). Rescue means OFF was worse
than ON (the mechanism helped). Harm means OFF was better. Outcome order: solved first, then graded accuracy. 95% Wilson
intervals. The token delta is OFF minus ON billed tokens; a positive value means the mechanism saved tokens.

| mechanism (toggle) | tier | activations | strict pairs | rescue | harm | neutral | token delta per pair | verdict |
|---|---|---|---|---|---|---|---|---|
| `duplicate_guard` (`guard:duplicate_guard`) | cogito:8b | 9 | 5 | 2/5 [12%, 77%] | 1/5 [4%, 62%] (grading noise, below) | 2 | 0, +12.2k, +62.3k, +8.3k, +44 | **keep (weak)** |
| `duplicate_guard` | gemma4:e4b | 1 | 0 | - | - | - | - | inconclusive |
| `repetition_guard` (`guard:repetition_guard`) | cogito:8b | 6 | 4 | 1/4 [5%, 70%] | 0/4 [0%, 49%] | 3 | -44, +61.3k, -3.7k, +13.5k | **keep (weak)** |
| `repetition_guard` | gemma4:e4b | 1 | 0 | - | - | - | - | inconclusive |
| `stall_deliverable` (`stall-off`) | cogito:8b | 7 | 3 | 0/3 [0%, 56%] | 0/3 [0%, 56%] | 3 | +63.8k, +54.6k, +2.5k | **keep on cost**; outcome inconclusive |
| `stall_deliverable` | gemma4:e4b, qwen3:14b | 2, 1 | 0 | - | - | - | - | inconclusive |
| `write_before_read_guard` | cogito:8b | 2 | 0 | - | - | - | - | inconclusive |
| tool-failure redirect (`controller:toolFailureRedirect`) | cogito:8b | 8 | 2 | 0/2 | 0/2 | 2 | +14.5k, +62 | **inconclusive: fix delivery first** |
| tool-failure redirect | gemma4:e4b | 9 | 4 | 0/4 [0%, 49%] | 0/4 | 4 (all byte-identical) | 0, 0, 0, 0 | **inconclusive: fix delivery first** |
| RI early stop (`controller:earlyStop`) | cogito:8b | 2 | 2 | 0/2 | 0/2 | 2 (byte-identical) | 0, 0 | inert here (fires at the cap) |
| `blocked_guard`, `available_tool_guard`, `side_effect_guard`, `meta_tool_dedup_guard`, `unconsumed_evidence_guard`, strategy switch | all | **0** | - | - | - | - | - | no data (never fired in 290 runs; H3 runs with strategy switching off) |
| `loop_guidance` | cogito 15 runs, gemma 2, qwen3:14b 1 | not forked | - | - | - | - | - | **unmeasurable: no off-switch** |
| grounding redirect (`applyGroundedTerminalGate`) | cogito 46 runs, qwen3:4b 5, qwen3:14b 6, gemma 3 | not forked | - | - | - | - | - | **unmeasurable: no off-switch** |

**How the brief's rule was applied.** The rule is "keep: rescue > harm and the interval excludes 0". The Wilson lower
bound of a rescue rate excludes 0 as soon as one rescue is seen, so that rule alone is weak. `duplicate_guard` (2 vs 1)
and `repetition_guard` (1 vs 0) pass it, but a paired sign test on rescue vs harm gives p = 1.0 for both. Hence "keep
(weak)": the direction is consistent, and the size is not established. No mechanism met "soften or delete":

- none had harm ≥ rescue with a real harm;
- none had "no rescue with a cost": every outcome-neutral mechanism saved tokens or cost nothing.

**The one harm pair is grading noise.** It is `duplicate_guard`, aoa cogito:8b rw-6 run 0, fork at call 8.

- Both arms end `failed` at the exit gate on `output-not-fabricated-measurement`. Both final answers invent benchmark
  numbers.
- The grader gave the OFF text 1.0 and the ON text 0.5.
- The guard changed only the wording of the last guidance block before an answer that was fabricated either way.

**Activations needed for a real verdict** (sign test, alpha 0.05 two-sided, power about 0.8):

| mechanism | assumption from the data | strict pairs needed | activations needed at the 42% strict fidelity seen here |
|---|---|---|---|
| `duplicate_guard` | rescue about 40%, true harm about 0 | 6 rescues with 0 harms: about 15 pairs | about 36 (have 9) |
| `duplicate_guard` | if the 1 harm in 5 is real (20%) | about 68 discordant: about 110 pairs | about 260 |
| `repetition_guard` | rescue about 25%, harm 0 | 6 rescues: about 24 pairs | about 57 (have 6) |
| `stall_deliverable` (cost) | tokens saved in every pair | 6 of 6 pairs | about 14 (have 7) |
| tool-failure redirect | after the delivery fix | unknown: the current data measures a nudge that is mostly not sent | re-fork after the fix |

Fresh recordings at HEAD raise fidelity (next section) and cut those activation counts by up to about 2x.

## Fidelity: ON-control reproduction

A pair counts (strict) only when the ON control matches the recording on all three of: solved flag and accuracy, the
replayed prefix, and every request.

| corpus (recording commit, distance to HEAD) | tier | pairs | reproduced (strict) | live suffix drifted, same outcome | outcome drifted | prefix diverged (code changed) |
|---|---|---|---|---|---|---|
| finished-work (`db0148a3e`, 11 commits, 23 behavior files) | cogito:8b | 5 | **5** | 0 | 0 | 0 |
| finished-work | gemma4:e4b | 6 | 1 | 4 | 0 | 1 |
| release-head (`c0d047c26`, 28 commits, 36 files) | cogito:8b | 18 | 9 | 1 | 2 | 6 |
| release-head-14b (`c0d047c26`) | qwen3:14b | 1 | 0 | 0 | 0 | 1 |
| aoa-retry-seeded off (`71ce674a7` cogito, 53 commits; `b92bf2837` gemma, 44 commits) | cogito:8b | 11 | 2 | 1 | 3 | 5 |
| aoa-retry-seeded off | gemma4:e4b | 7 | 3 | 0 | 0 | 4 |
| **all** | | **48** | **20 (42%)** | 6 | 5 | 17 |

- **Code distance drives prefix divergence.** At 11 commits, cogito reproduced 5 of 5. At 28 commits it was 9 of 18,
  and at 53 commits 2 of 11.
  - Most rw-7 prefixes diverge 1 call before the redirect fires. The never-ran rule (`ed2ef5100`) changed what the
    kernel sends there.
  - Every rw-7 tool-failure-redirect pair from release-head and aoa is excluded for that reason.
- **gemma4:e4b live decode is not request-exact under a seed.** 4 of 6 finished-work controls kept the outcome but
  sent different live requests. The table's "lenient n" column (same outcome, faithful prefix) adds these 6 pairs. None
  of them is a rescue or harm, except one more `duplicate_guard` rescue on cogito (aoa h3-todo-heavy run 1, 0.33 →
  0.17).
- **qwen3:14b:** the corpus has 1 forkable activation, and its prefix diverged.
- **qwen3:4b (canary):** 0 forkable activations in 60 runs. Its only listed mechanism, the grounding redirect (5 runs),
  has no switch.
- **Fork fidelity limits.**
  - Thinking text is replayed only when the trace holds all of it.
  - A prefix whose request the current code changed goes live from that call (`prefixDivergedAt`). Those pairs are
    excluded, not repaired.
  - Divergence points per pair are in `pairs.json` (`on.firstDivergence`, `off.firstDivergence`) and in the pair list
    from `scripts/analyze.ts`.

## What the forks show beyond the rates

1. **The tool-failure redirect's nudge is overwritten before the model sees it.**
   - The controller's `append-system-nudge` appends to `pendingGuidance.errorRecovery`
     (`packages/reasoning/src/kernel/capabilities/reflect/reactive-observer.ts:468`).
   - Kernel writers of the same kind use `contributeGuidance`, which replaces text per kind (`foldSignals`,
     `packages/reasoning/src/kernel/state/guidance-channel.ts:104-110`).
   - One of those writers is the recovery steer ("Recovery required: prior tool path failed (file-read). Retry
     file-read with corrected arguments/evidence. Do not finalize yet. (1/2)", built at
     `packages/reasoning/src/kernel/loop/runner-helpers/recovery-steering.ts:170`; its callers include
     `stall-deliverable.ts:341-378`).
   - In gemma4:e4b ab-trap-5 run 0, the redirect was dispatched at iteration 3, and call 3's guidance holds only the
     steer.
   - Overall the nudge text ("has failed N times in a row ... Stop retrying that call") appears in a request in 3 of 17
     ON forks. The other 14 dispatched it and never sent it, so the 4 gemma OFF arms are byte-identical to ON.
   - The escalation (the dispatcher early stop) does act: cogito OFF arms ran 0-14 more calls (7 of 8 ran longer).
   - The two texts also disagree: the controller says stop retrying, the kernel says retry and do not finalize.
2. **`duplicate_guard` and `repetition_guard` overlap.**
   - With `duplicate_guard` off, `repetition_guard` refused the same call with the **same observation text** in 2 of 9
     activations (release-head h3-todo-heavy run 0, rw-7 run 0).
   - In release-head h3-todo-heavy run 2, each of `duplicate_guard`, `repetition_guard` and stall handling, switched
     off alone, gives the same result: about 13 calls and +61k-64k tokens at the same 0.50 accuracy. These are layered
     backstops on one loop: the first to fire ends it, and the others would catch it later at higher cost.
   - This is a merge candidate (one dedup refusal with one text), not a delete. The evidence is 2 same-text
     substitutions; test it before acting.
3. **Switching off stall handling changes the run 1-3 calls before `guard:stall_deliverable` fires** (2 of 3 strict
   pairs; OFF diverged at calls 6 and 10 for activations at 9 and 11).
   - Stall handling acts earlier through required-tool nudges and recovery steers that carry no `stall_deliverable` key.
   - So `stall-off` measures stall handling as a whole, not the terminal stall deliverable alone.
4. **The RI early stop fires after the run's last model call** in both activations (h3-todo-heavy at the iteration
   cap). OFF arms are byte-identical. In this corpus it never shortened a run.

## Setup

- **Code.** Forks ran at dev `85d8421b9` + `cc63d9412`. Two commits landed mid-run (`bc5dc9b2d`, `cc63d9412`). They are
  type-only: an optional event field in `core`, a type alias in `tools`. No change to requests or kernel behavior.
- **Fork tool changes** (`packages/benchmarks/src/fork/fork-replay.ts`; tests in
  `packages/benchmarks/tests/fork-replay.test.ts`, 10 pass):
  - The stale `ri-controller-off` toggle (controller removed, stall threshold 4 → 2) is replaced by single-mechanism
    toggles:
    - `guard:<id>` for every `GUARD_IDS` entry (`withHarness({ disabledGuards: [id] })`);
    - `controller:earlyStop`, `controller:strategySwitch`, `controller:toolFailureRedirect` (the per-key controller
      flags; the controller stays present);
    - `stall-off` (`withStallPolicy({ stallThreshold: 1_000_000 })`).
  - Both arms pin the recording's `Date:` line (`withEnvironment({ Date })`) and its stall threshold:
    - the recorded `mechanisms.stallThreshold` when present;
    - else 4 with reactive intelligence and 2 without, with no long-horizon profile.
  - The pins are written on each fork record (`pinned`). The date refusal now applies only when the prompt has no
    `Date:` line.
  - Tiers registered by a scratch wrapper at recording time (gemma4:e4b, qwen3:14b) resolve as local Ollama models from
    the results' `modelDigests`.
- **Corpus.** These results files, with rw-9 (random port) and 3 timed-out cells excluded:
  - `2026-12-02-h3-finished-work/results.json` (seed 6000);
  - `2026-12-02-h3-release-head/results-main.json` and `results-qwen3-14b.json` (seed 5000);
  - `Ablations/2026-12-02-act-or-answer-retry-seeded/results/off-*.json` (seed 3000).

  The per-cell seed is on every fork record (`seed`). `scripts/inventory.ts` writes `manifest.json`: 48 activations,
  with the fork point at the first event carrying the mechanism's activity key.
- **Runs.**
  - `scripts/run-forks.ts` ran 96 forks: one per process, one at a time, foreground chunks under 590 s.
  - Before each fork it runs the bench's contention check. It waited out two refusals: another agent's `bun test
    packages/runtime` held an Ollama connection, and host load was 0.88-1.12 per CPU. `--allow-contention` was never
    used.
  - Model time: 22 min summed fork wall time, about 40 min elapsed with waits. That is well under the 3-hour cap. The
    manifest is complete.
- **Outputs** (in `2026-12-02-guard-fork-ablation/`):
  - `forks/<corpus>--<mechanism>.json`: fork records with repo-relative trace paths;
  - `pairs.json`;
  - `scripts/analyze.ts` (verdict table and pair list), `scripts/fidelity.ts` (control fidelity), `scripts/keys.ts`
    (activity-key census).
  - Fork traces: `packages/benchmarks/benchmark-traces/guard-fork-ablation/` (gitignored).

## Next measurements (owner call)

1. **Fix the redirect delivery, then re-fork the 17 tool-failure-redirect activations.** Owner: reasoning (guidance
   channel) or reactive-intelligence. Without the fix the mechanism mostly does nothing, so no rate means anything.
2. **Off-switches for `loop_guidance` and the grounding redirect.** These are the two most frequent unmeasured
   mechanisms (cogito: 15 and 46 runs).
   - `loopDetection.guidanceCycles` exists on the kernel run options, but no builder path reaches it. Its 0 means "stop
     on first detection", not "off".
   - The grounding gate has no switch at all.
3. **Fresh seeded recordings at HEAD on cogito:8b, gemma4:e4b and qwen3:14b,** on the tasks where these mechanisms fire
   (h3-todo-heavy, rw-7, rw-6). Size k by the activation targets above, then fork them the same day. At 11 commits'
   distance, cogito controls reproduced 5 of 5.
