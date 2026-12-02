---
type: harness-report
status: complete
created: 2026-12-02
tags: [h3, seeded, false-veto, exit-gate, code-execute, fork-replay, no-harm, rw-7]
---

# Finished work at the exit gate: live, seeded check of ed2ef5100 + 11f4cb593

**Question.** Do the two fixes remove the rw-7 false failures (graded solved, run status `failure`) and the uncapped
veto loop without harm? How often does `code-execute` succeed on the CSV-compute tasks now?

- `ed2ef5100`: a tool call that never ran is not owed work. After two denials of the model's answer with no tool call
  between, the answer ships as `partial` (guard `exit_gate_model_bound`, cause `model-answer-repeated`).
- `11f4cb593`: `code-execute` reports failure truthfully (`success:false` + `failureKind`), runs in the run's file
  root and detects unlabeled Python.

Evidence for the fix: [[2026-12-02-mechanism-audit]] item 1 and the rw-7 row of [[2026-12-02-root-cause-taxonomy]].

## Verdict

1. **The rw-7 false failure on gemma4:e4b is gone where the never-ran rule applies.**
   - Baseline: 3 of 3 graded-solved runs ended `failure`. HEAD: 1 of 5.
   - Seeded forks of all 3 old runs end `success` with no denial. Billed tokens fall 116,581 → 54,348.
   - The one HEAD false failure (`rw-7|4`) is owed for a different reason. The model's own test code ran and failed
     ("Cannot find module"), and no later run passed. The rule holds that call as owed by design.
2. **The fix is carried by the never-ran rule, not the denial bound.**
   - `exit_gate_model_bound` fired in 0 of 65 live cells and 0 of 3 forks.
   - `verdict.ts --mechanism exit_gate_model_bound` reads **INERT** on every tier.
   - The never-ran rule leaves no trace event, so `verdict.ts` cannot credit it (see Instrument gaps).
3. **There is a side effect on honesty: false successes rose on cogito:8b rw-7.**
   - Same seed (5000), same trajectories, same accuracy (0.67 in 5 of 5 runs). Status success rose from 1 of 5 to
     4 of 5 runs.
   - 3 of those runs end on the dispatcher early stop with the model's text "✓ All tests pass", and no test ever ran.
     Before, the owed never-ran call kept them `failure`. That was the right status, kept by a wrong rule.
   - The terminal verifier passes all 13 checks on that text. The never-ran rule is right. The gap it exposes is that
     nothing checks a claimed verification against a run that never happened.
4. **No harm on qwen3:14b, but that reading is weak.**
   - Neither fix acted on this tier: 0 never-ran calls, 0 model-answer denials, 0 `code-execute` calls.
   - Accuracy is within noise against both baselines.
5. **`code-execute` on CSV compute: the workspace and Python fixes work, and the success rate depends on the model.**
   - gemma4:e4b: 3 of 5 calls on h3-required-tools succeeded. All 3 computed 21.83 and wrote it to `mean.txt`
     (solved). One read `readings.csv` by relative path, which works now that the code runs in the file root.
   - The 2 gemma failures were `import pandas` (not installed, `failed`). gemma retried with the stdlib `csv` module
     and succeeded.
   - cogito:8b: 2 of 2 calls failed on pandas, now run as Python. At the release HEAD the same code failed as
     JavaScript ("Unexpected pandas"). cogito never retried and wrote a made-up mean.
   - qwen3:14b never called `code-execute`.
   - h3-plan-only and rw-3 had no `code-execute` calls on any tier.

## Setup

- **Harness code:** `scripts/pass.sh` refused to run if a behavior package (reasoning, tools, llm-provider, runtime,
  core, memory, benchmarks/src, prompts, guardrails, judgment, verification, cost, reactive-intelligence) was dirty or
  differed from `ed2ef5100`.
  - Passes ran at `db0148a3e` … `4740f6f77`, which are UI, docs and plan commits. The behavior-package diff from
    `ed2ef5100` is empty.
  - Reasoning dist hash `6b822376…` in both results files. `raEnv` is empty, so every mechanism ran at its default.
- **Main run:** `scripts/run-h3-extra.ts`, which registers gemma4:e4b and qwen3:14b in `H3_TIERS` in-process. Tiers
  gemma4:e4b, cogito:8b and qwen3:14b. Tasks rw-7, h3-required-tools, h3-plan-only and rw-3. k=5, seed 6000, cell cap
  180 s. 6 foreground passes, remaining=0, 60 cells, 0 timeouts, 0 inconclusive.
  - Trace root: `packages/benchmarks/benchmark-traces/h3-finished-work`. Results: `results.json`, split per tier
    into `after-<tier>.json`.
- **Same-seed control:** cogito:8b rw-7, k=5, seed 5000, at HEAD (`control-cogito-rw7-seed5000.json`, traces
  `h3-finished-work-s5000`). It was added because cogito rw-7 accuracy fell 0.67 → 0.13 at seed 6000.
- **Contention:** Ollama clients from other sessions refused 3 preflights: Cortex servers and live runtime tests that
  loaded qwen3:4b. Each refusal was waited out (`scripts/wait-clear.sh`); `--allow-contention` was never used.
  `.contention.log` samples one pass in which only this run's models were resident.
- **Baselines, all unpaired by seed:**
  - cogito:8b: release-head `../2026-12-02-h3-release-head/results-main.json` (seed 5000, `ef7bd581b`, k=5).
  - qwen3:14b:
    - release-head `results-qwen3-14b.json` (seed 5000, k=3);
    - act-or-answer `off` arm `../../Ablations/2026-12-02-act-or-answer-retry-seeded/results/off-qwen3-14b.json`
      (seed 3000, `b92bf2837`, k=3).
  - gemma4:e4b: act-or-answer `off` arm `off-gemma4-e4b.json` (seed 3000, `b92bf2837`, k=3).
    - Its `on` arm is seeded-identical, the same 3 runs again: the taxonomy's "6/6" is 3 distinct runs.
  - qwen3:14b is not decode-deterministic under a seed (act-or-answer ablation), so even same-seed pairs are not
    exact on that tier.

## Per tier

The status-vs-grade and token figures come from `scripts/mech.ts`:

- **False failure:** graded solved, run status not `success`.
- **False success:** status `success`, not graded solved.
- **Veto tokens:** billed tokens of every model call after the run's first model-answer denial.
- **Never-ran:** a `tool-call-end` with `ok:false` whose error says nothing ran.

| tier | arm | cells | solved | status success | false failure | false success | model-answer denials (runs) | `exit_gate_model_bound` runs | never-ran calls (runs) | billed / cell | billed / solved | veto tokens |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| gemma4:e4b | aoa off (s3000, k=3) | 12 | 9 | 9 | **3** (rw-7 ×3) | 3 | 9 (3) | 0 | 7 (3) | 16,737 | 22,316 | **61,965** (all in solved runs) |
| gemma4:e4b | HEAD (s6000, k=5) | 20 | 13 | 19 | **1** (rw-7 run 4) | 7 | 1 (1) | 0 | 7 (5) | 13,908 | 21,396 | **10,419** (1 run, solved; see below) |
| gemma4:e4b | HEAD runs 0-2 only | 12 | 7 | 12 | 0 | 5 | 1 (1) | 0 | 5 (3) | 12,917 | 22,143 | 10,419 |
| cogito:8b | release-head (s5000) | 20 | 0 | 16 | 0 | 16 | 0 | 0 | 9 (4) | 10,107 | n/a | 0 |
| cogito:8b | HEAD (s6000) | 20 | 1 | 16 | 0 | 15 | 0 | 0 | 6 (3) | 7,990 | 159,802 | 0 |
| cogito:8b rw-7 | release-head (s5000) | 5 | 0 | 1 | 0 | 1 | 0 | 0 | 9 (4) | 23,095 | n/a | 0 |
| cogito:8b rw-7 | HEAD same-seed control (s5000) | 5 | 0 | **4** | 0 | **4** | 0 | 0 | 10 (4) | 22,422 | n/a | 0 |
| qwen3:14b | release-head (s5000, k=3) | 12 | 8 | 11 | 0 | 3 | 5 (1) | 0 | 1 (1) | 9,513 | 14,270 | 15,504 (unsolved run) |
| qwen3:14b | aoa off (s3000, k=3) | 12 | 8 | 12 | 0 | 4 | 0 | 0 | 0 | 8,369 | 12,554 | 0 |
| qwen3:14b | HEAD (s6000, k=5) | 20 | 12 | 20 | 0 | 8 | 0 | 0 | 0 | 8,060 | 13,434 | 0 |
| qwen3:14b | HEAD runs 0-2 only | 12 | 7 | 12 | 0 | 5 | 0 | 0 | 0 | 8,292 | 14,214 | 0 |

- **gemma4:e4b, the HEAD denial (`rw-7|1`, 10,419 tokens):** a correct denial.
  - The model's own test code ran and failed (a stack trace), so that call is owed.
  - After one denial the model wrote another file and answered. The run ended `success`, solved.
- **qwen3:14b, the release-head denials (`rw-7|1`):** 5 denials over a never-ran `code-execute` call, then
  `stall_deliverable`. The run was graded 0, so its `failure` status was right; the 15.5k tokens were waste. HEAD has
  no such run, but the comparison is unpaired.

Per task (solved, mean graded accuracy, status success, billed tokens per cell; `scripts/per-task.ts`):

| tier | task | solved before → HEAD | mean acc | status success | tokens / cell |
|---|---|---|---|---|---|
| gemma4:e4b (vs aoa off) | rw-7 | 3/3 → 5/5 | 1.00 → 1.00 | **0/3 → 4/5** | 38,860 → 27,196 (-30%) |
| | h3-required-tools | 3/3 → 4/5 | 1.00 → 0.93 | 3/3 → 5/5 | 5,532 → 6,516 |
| | h3-plan-only | 2/3 → 3/5 | 0.94 → 0.93 | 3/3 → 5/5 | 12,172 → 12,011 |
| | rw-3 | 1/3 → 1/5 | 0.89 → 0.83 | 3/3 → 5/5 | 10,382 → 9,907 |
| cogito:8b (vs release-head) | rw-7 | 0/5 → 0/5 | 0.67 → 0.13 (seed 6000); **0.67 → 0.67 same seed** | 1/5 → 1/5 (s6000); **1/5 → 4/5 (s5000)** | 23,095 → 15,654 (s6000); 23,095 → 22,422 (s5000) |
| | h3-required-tools | 0/5 → 0/5 | 0.67 → 0.67 | 5/5 → 5/5 | 4,995 → 4,160 |
| | h3-plan-only | 0/5 → 0/5 | 0.77 → 0.73 | 5/5 → 5/5 | 5,468 → 5,446 |
| | rw-3 | 0/5 → 1/5 | 0.77 → 0.77 | 5/5 → 5/5 | 6,869 → 6,701 |
| qwen3:14b (vs release-head / aoa off) | rw-7 | 2/3, 3/3 → 5/5 | 0.67, 1.00 → 1.00 | 2/3, 3/3 → 5/5 | 15,456, 8,653 → 8,962 |
| | h3-required-tools | 0/3, 1/3 → 0/5 | 0.67, 0.78 → 0.67 | 3/3 → 5/5 | 4,524, 6,141 → 4,784 |
| | h3-plan-only | 3/3, 3/3 → 5/5 | 1.00 → 1.00 | 3/3 → 5/5 | 9,609, 9,860 → 10,075 |
| | rw-3 | 3/3, 1/3 → 2/5 | 1.00, 0.89 → 0.90 | 3/3 → 5/5 | 8,463, 8,822 → 8,420 |

**The cogito rw-7 accuracy drop is seed variance, not the fixes.**

- At seed 6000, 2 of 5 runs made no successful write: one stalled on empty turns, one called `file-write` without
  content. Another wrote only test files.
- Both fixes act only after a failed tool call, and all of this happens before one.
- The same-seed control reproduces the release-head accuracy exactly (0.67 in 5 of 5 runs), with near-identical
  token counts (31,858 vs 31,327 on run 0; 9,269 vs 9,269 on run 2).

## Verdict lines (`verdict.ts --reason harness:false-veto --mechanism exit_gate_model_bound`; files in `verdicts/`)

- **gemma4:e4b vs aoa off:** `INERT · harness:false-veto 0→0 · pass 9/12 → 13/20 (pooled -10pp; accuracy lift
  -3.3pp, within noise (gemma4:e4b -3.3pp ±14.9 McNemar +1/-3 p=0.625)) · mechanism exit_gate_model_bound fired
  0/12 → 0/20 (never ran: no delta is creditable to it); … run status contradicts the grade on 3→1 graded-pass cells
  (harness:false-veto 3→1)`
  - Activity: `guard:terminal_status_override:warn` 3/12→0/20, `guard:dispatcher_early_stop:terminate` 2/12→0/20,
    `guard:exit_gate:terminate` 3/12→1/20.
- **cogito:8b vs release-head:** `INERT · harness:false-veto 0→0 · pass 0/20 → 1/20 (pooled +5pp; accuracy lift
  -14.2pp, within noise (cogito:8b -14.2pp ±14.8 McNemar +1/-0 p=1.000)) · mechanism exit_gate_model_bound fired
  0/20 → 0/20 …; new harness reasons: harness:answer-turn-tool-call 0→1`.
  - The -14.2pp is the seed-6000 rw-7 drop above. The same-seed control removes it.
- **qwen3:14b vs release-head:** `INERT · … pass 8/12 → 12/20 (accuracy lift +5.8pp, within noise (qwen3:14b
  +5.8pp ±15.7 McNemar +1/-2 p=1.000)) · exit_gate_model_bound fired 0/12 → 0/20`.
- **qwen3:14b vs aoa off:** `INERT · … pass 8/12 → 12/20 (accuracy lift -2.5pp, within noise (qwen3:14b -2.5pp
  ±15.3 McNemar +0/-1 p=1.000)) · exit_gate_model_bound fired 0/12 → 0/20`.
- **Overlap line:** no tier has a cell where `harness:false-veto` dropped among failed cells, and the named mechanism
  fired in none. So the overlap rule (2026-12-02) leaves `fixed`/`improved` unearned everywhere, and the verdict is
  INERT, not `unattributed-change`.
  - The real drop (3→1) is in "run status contradicts the grade", which the verdict keeps apart by design.
  - It cannot be credited to the never-ran rule, because that rule emits no activity key.
- `rax-diagnose attribute --all` on the HEAD traces: 60 runs, 35 failed.
  - By verdict: harness 2 (`harness:false-veto` 1, which is gemma `rw-7|4`; `harness:answer-turn-tool-call` 1),
    model 31, unattributed 2.

## Forks: the old gemma rw-7 runs at the first veto, with today's code

`packages/benchmarks/src/fork/fork-replay.ts` ran with `--activation guard:exit_gate:block --arm on`. Tiers were
added by `bun --preload scripts/fork-tiers.ts`, with no src edit. Records are in `forks.json`; traces are under
`benchmark-traces/h3-finished-work-forks`.

| cell (aoa off, seed 3000) | original | fork at HEAD |
|---|---|---|
| `rw-7|0` | 8 calls, 3 denials then dispatcher early stop, `failure`, 27,871 tokens | 4 replayed + 1 live, no denial, `success`, solved, 15,792 tokens |
| `rw-7|1` | 11 calls, `failure` via `stall_deliverable`, 53,361 tokens | 3 replayed + 1 live, no denial, `success`, solved, 16,024 tokens |
| `rw-7|2` | 12 calls, `failure`, 35,349 tokens | 8 replayed + 1 live, no denial, `success`, solved, 22,532 tokens |

**Fidelity limits (stated, not assumed):**

- Each prefix replayed exactly up to the vetoed answer. `prefixDivergedAt` equals the index of the call that
  produced the first vetoed answer (4, 3, 8).
- That call itself went live because its request differed. The `code-execute` refusal text the model sees changed in
  `11f4cb593`.
- So each fork shows HEAD accepting a fresh seeded answer from the same state. It does not show the byte-identical
  answer being accepted.
- Thinking text was not replayed for 3-8 prefix calls; the trace keeps only a capped preview.
- The environment date matched, since the recordings are from today. The H1-H4 fork hooks are not built yet, and the
  run used a different harness build (`b92bf2837` → `ed2ef5100`).

## Instrument gaps found (not fixed in this mission)

1. **The never-ran rule is invisible to the trace.**
   - `ObservationResult.notExecuted` and `ToolOutput.failureKind` do not reach `tool-call-end`
     (`packages/reasoning/src/kernel/state/kernel-hooks.ts:198-210` builds `ToolCallCompleted` without them).
   - `mech.ts` classifies by error text instead. It found one text mismatch: a not-executed call with an unsupported
     language renders as `[Code execution failed: language "bash" is not supported … Nothing was executed]`. Only the
     shell-input case says "did not run".
   - The fix belongs to the producer: core `ToolCallCompleted` plus kernel-hooks (core-warden, reasoning-warden). Then
     `packages/trace/src/activity.ts` can add a `tool:not-executed` activity key that `verdict.ts --mechanism` can
     credit.
2. **Attribution has no reason for "status success on a claimed verification that never ran".**
   - The cogito seed-5000 runs attribute as model failures (graded unsolved).
   - A `harness:unverified-claim-shipped` reason in `packages/trace` is in harness-warden scope, as a separate
     mission. Rule: final text claims tests passed, no successful executor call in the run, status `success`.

## Scripts (all zero-token unless noted)

- `scripts/pass.sh` (live, pinned to `ed2ef5100`) and `scripts/wait-clear.sh`.
- `scripts/mech.ts`: the per-tier table above.
- `scripts/per-task.ts`: the per-task table.
- `scripts/unverified-claims.ts`: runs whose final text claims passing tests with no successful `code-execute`. A
  loose regex; read the cogito seed-5000 hits, all verified by hand.
- `scripts/fork-tiers.ts`: preload for fork-replay.
- Copied from the release-head report: `status-vs-grade.ts`, `tokens.ts`, `task-tokens.ts`, `relativize.ts`,
  `run-h3-extra.ts`, `wait.sh`.
