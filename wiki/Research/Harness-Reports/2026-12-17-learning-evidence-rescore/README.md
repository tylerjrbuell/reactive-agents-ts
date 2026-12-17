---
type: experiment
status: complete
created: 2026-12-17
tags: [harness, lift-gate, learning-evidence, instrument, re-score, calibration, memory]
---

# Learning-evidence re-score of two past learner runs (zero tokens)

The RSI report's P1 (owner-approved change to a protected instrument, 2026-12-17) says a learner is judged on three reads: target repair, related-failure transfer and held-out net change. Each read is taken against a mandatory matched arm. A matched arm is a control variant with the same search/retry budget as the learner, and no failure traces or learned artifacts. The bench lift gate now attaches that block when a report carries a `learningSplit` (`packages/benchmarks/src/gate/learning.ts`, which calls `@reactive-agents/eval`'s `evaluateLearningEvidence`). Under the "instrument first" rule, the new instrument is run on existing results before it judges anything new. This report is that run. It spends no tokens, and it re-reads two committed past runs.

## Decision rule (stated before any number)

- Each task gets a role from what the learner saw. The roles come only from the run's own design docs (pre-registration, README, drive spec or script).
- A role with no tasks is reported as "not measured", never as 0.
- Neither run had a matched arm. The expected result is therefore INCOMPLETE, with no matched-arm share. The numbers show what is missing. They are not lift.
- Both runs used local Ollama tiers. The gate gets the same tier options as the bench CLI (`gateOptionsFor`, provider `ollama`, so token-free). The cost leg is reported on the receipt but does not bind.
- The partition was set by the dispatching brief before the re-score ran. It was not changed after the results were seen.

## Inputs

| run | fixture | source and provenance |
|---|---|---|
| Adaptive calibration, cogito:8b, 2026-11-19 | `packages/benchmarks/tests/fixtures/learning-evidence/adaptive-calibration-2026-11-19.json` (all 131 cells, unfiltered) | `~/h3-traces-adaptive-lift-cogito/{off,on,swap}.json`. sha256: off `bfcee756…0ffd`, on `8aecb9c2…7adb`, swap `89e6e9b7…23eb` (full hashes in the fixture). git `994843dda`. |
| Memory bootstrap/flush, cogito:14b + qwen3:14b, 2026-08-21 | `packages/benchmarks/tests/fixtures/learning-evidence/memory-flush-2026-08-21.json` | `wiki/Research/Ablations/2026-08-21-memory-bootstrap-flush-default-on.md`, sha256 `0991293b…f6bf`. cogito cells come from the doc's raw JSON line (a test checks the transcription). qwen3 cells come from the doc's per-cell table, because the raw log was in a session tmp dir and is gone. |

Reproduce with `bun packages/benchmarks/src/gate/learning-evidence-rescore.ts`. To rebuild the adaptive fixture from the H3 files, add `--build-adaptive-fixture <dir>`. The pins are in `packages/benchmarks/tests/learning-evidence.test.ts`.

### Split per run

**Adaptive calibration.**
- Every task is `held-out`. Calibration learns from model probes, not from these bench tasks, so the learner never saw them.
- Candidate budget: `cellTimeoutSec=180,k=5`, from `drive-spec-cogito.json`.
- There is no matched arm, for two reasons:
  - OFF bundles calibration `skip` with `RA_ACT_OR_ANSWER=0`. That is two switches, so OFF is not the same budget without learning.
  - SWAP runs another model's learned calibration artifact. It fails the "no learned artifacts" condition.
- Balanced rule: a (taskId, run) pair is kept only when all three arms have a measured cell for it.
  - Kept: 43 pairs per arm.
  - Dropped: `h3-plan-only` run 3, measured in off and on only.
  - This matches the 2026-11-19 README ("43 per arm, 1 off and 1 on cell dropped"). That README's subset was built in a scratchpad. The rule now runs in code on the full fixture.

**Memory flush.**
- One task, `session-2-recall`, with role `target`. The learner saw the session-1 facts of exactly this failure class (cross-session recall).
- Related and held-out tasks: none were run.
- No matched arm. The OFF arm had no memory and no equal-budget control.
- Candidate budget: `maxIterations=8,strategy=reactive (per session)`. This is declared in `memory-bootstrap-ablation.ts` at `b37c78668`, for both arms.
- Per-run accuracy is 1 when all three facts were recalled, else 0. Billed tokens = raw = `combinedTokens`.

## Receipts

### 1. Adaptive calibration (off baseline, on candidate)

```
LIFT GATE · on vs off
  tier                 base    cand      lift       tok  verdict
  cogito:8b            66.1    76.7   +10.7pp     +9.8%  BELOW
    · tokens raw +9.8% | billed +9.8% (scored: billed) | billed x1.10/run | cacheHit 0.0%
    · (12 per-task rows omitted here; printed by the CLI)
    · exact McNemar (run-paired, nominal): +3 gained / -0 lost of 43 pairs, p=0.250
    · runsNeeded: 364/cell for 80% power at ≥3pp over 12 task(s) (have 3)
    · passK: underpowered (pass^8 needs n ≥ 8 per cell) — not evaluated, never blocks
  AGGREGATE  10.7pp · 9.8% billed tok · tiers=1
  DECISION: OPT-IN — OPT-IN · 1 tier(s) · 10.7pp lift · 9.8% billed tok — below the promotion bar
  LEARNING EVIDENCE · INCOMPLETE (missing: target-repair, related-transfer, matched-arm) · source=wiki/Research/Harness-Reports/2026-11-19-adaptive-lift/PREDICTIONS.md
    target repair         not measured (no tasks with role target in the report)
    related transfer      not measured (no tasks with role related in the report)
    held-out net change   +10.7pp ± 9.7     matched n/a      share n/a (no matched arm)   learning n/a
    matched arm: none · budget matched no · billed n/a
    No lift claim: this block reads evidence; the DECISION above is unchanged.
  context only (SWAP vs ON; SWAP carries another model's learned calibration, so it is NOT a matched arm): -1.9pp, billed +8.5%
```

### 2. Memory bootstrap/flush (off baseline, on candidate)

```
LIFT GATE · on vs off
  tier                 base    cand      lift       tok  verdict
  cogito:14b            0.0   100.0  +100.0pp    +80.6%  PASS
    · tokens raw +80.6% | billed +80.6% (scored: billed) | billed x1.81/run | cacheHit 0.0%
    · exact McNemar (run-paired, nominal): +4 gained / -0 lost of 4 pairs, p=0.125
    · runsNeeded: 2423/cell for 80% power at ≥3pp over 1 task(s) (have 4)
    · passK: underpowered (pass^8 needs n ≥ 8 per cell) — not evaluated, never blocks
  qwen3:14b             0.0    66.7   +66.7pp   +120.9%  BELOW
    · tokens raw +120.9% | billed +120.9% (scored: billed) | billed x2.21/run | cacheHit 0.0%
    · exact McNemar (run-paired, nominal): +2 gained / -0 lost of 3 pairs, p=0.500
    · runsNeeded: 4187/cell for 80% power at ≥3pp over 1 task(s) (have 3)
    · passK: underpowered (pass^8 needs n ≥ 8 per cell) — not evaluated, never blocks
  AGGREGATE  83.3pp · 100.7% billed tok · tiers=2
  DECISION: OPT-IN — OPT-IN · 2 tier(s) · 83.3pp lift · 100.7% billed tok — below the promotion bar
  LEARNING EVIDENCE · INCOMPLETE (missing: related-transfer, held-out-net-change, matched-arm) · source=wiki/Research/Ablations/2026-08-21-memory-bootstrap-flush-default-on.md
    target repair         +83.3pp ± 22.5    matched n/a      share n/a (no matched arm)   learning n/a
    related transfer      not measured (no tasks with role related in the report)
    held-out net change   not measured (no tasks with role held-out in the report)
    matched arm: none · budget matched no · billed n/a
    No lift claim: this block reads evidence; the DECISION above is unchanged.
```

## What is not measured, and why

| run | read | status | reason |
|---|---|---|---|
| adaptive | target repair | not measured | Calibration has no target task. It learns from model probes, not from bench failures. |
| adaptive | related transfer | not measured | Same reason: no task was labelled as a related failure class. |
| adaptive | held-out net change | measured, +10.7pp ± 9.7 | Single tier, n = 3-4 runs per task. This is within the 2026-11-19 pre-registered "underpowered" zone. |
| adaptive | matched arm | missing | OFF bundles `RA_ACT_OR_ANSWER=0`. SWAP carries a learned artifact. |
| memory flush | target repair | measured, +83.3pp ± 22.5 | Two tiers, n = 4 and 3. This is the one read that matches what the ablation measured. |
| memory flush | related transfer | not measured | No task of a related failure class was run. |
| memory flush | held-out net change | not measured | No task the learner never saw was run. Possible harm on unrelated tasks is unknown. |
| memory flush | matched arm | missing | No equal-budget control without stored memory was run. |

## Cross-checks against the original reports

- **Adaptive lift.** +10.7pp with a ±9.7 band is the same paired-by-task read as the 2026-11-19 README.
- **Adaptive baseline accuracy.** The baseline row reads 66.1%. The README's table reads 65.7%, because it pools cells. The gate averages per-task means.
- **Adaptive billed overhead.** The gate reads +9.8% (mean of per-task cell means). The README reads +7.6% (pooled totals, 238,235 vs 256,293). Neither figure binds on a local tier.
- **SWAP vs ON.** -1.9pp, the same as the README.
- **Memory-flush overhead.** +80.6% (cogito) and +120.9% (qwen3), unchanged.
- **Memory-flush DECISION.** It now reads OPT-IN, not the 2026-08-21 REWORK.
  - The cause is the gate's local-tier rule (owner ruling 2026-11-06: tokens on local tiers are free, so the cost leg is reported, not binding).
  - qwen3:14b at n=3 does not clear the 95% promotion band.
  - This is not a re-verdict of the mechanism. The 2026-08-21 REWORK stands for the paid-tier question it answered.
- **Source of the learning-evidence numbers.** They come from eval's tier statistics (`@reactive-agents/eval` `projectTierEvidence`), the one implementation. These agree with the bench rows here. In general they can differ slightly from the bench rows, because eval has no long-horizon class split and no per-task veto. The DECISION never reads them.
- **H3 abstention cells.** Four `ab-trap-4` cells per arm record `billedTokens: null` with `tokens: 0` (abstained). They are read as raw (0), the bench rule for unreported billing, never as a fabricated value.

## Ledger behavior

- This re-score is not written to `wiki/Research/Harness-Reports/improvement-ledger.json`.
- If either verdict were recorded, `recordGateOutcome` would copy the learning-evidence block onto the entry. It would not pin a regression baseline, because the block is incomplete (`complete: false`).
- Pin rule (owner ruling 2026-12-17): both ledger writers, the bench one (`packages/benchmarks/src/ledger.ts`) and the eval one (`packages/eval/src/gate/ledger.ts`), skip the pin on any incomplete learning-evidence block. That covers an unmeasured role, a missing matched arm and a budget mismatch. A learner with a matched arm but an unmeasured held-out read is therefore not pinned either.
- The bench writer leaves the entry's status unchanged. Only the pin is withheld.

## No lift claim

This report claims no lift, harm or learning for adaptive calibration or for memory bootstrap/flush. Neither run can separate gain from learning from gain from budget. Without a matched arm, the share of the candidate's gain that the budget alone buys is unknown, so `learning` reads n/a on every row.

The memory-flush target repair (+83.3pp) shows that the recall mechanism works on the task it was built for. It says nothing about related failures or held-out tasks. The adaptive held-out read (+10.7pp ± 9.7) is one tier, inside its pre-registered underpowered zone, with a confounded OFF arm.

A complete read needs three things:
1. A matched arm with the same declared budget, no failure traces and no learned artifacts. For adaptive calibration, that means OFF without the `RA_ACT_OR_ANSWER=0` bundle.
2. Tasks labelled target and related before the run.
3. At least two tiers.
