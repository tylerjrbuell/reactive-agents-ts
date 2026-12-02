---
type: harness-report
status: complete
created: 2026-12-02
tags: [h3, v0.20.0, verdict, seed, frontier, merged-fixes]
---

# Targeted H3 verify of the merged kernel fixes (2026-12-02)

Seeded targeted H3 cells for the fixes merged on `dev` after the v0.20 HEAD run, plus a frontier re-check of the
MCP probe cells. Baseline: `../2026-12-02-h3-v020-head/` (scorer v3).

## Setup

- **Harness code:** all cells ran at kernel source `4a3603516` (a no-behavior-change refactor of `exit-gate.ts` that
  landed before the first cell; the other commits during the run are docs and Cortex). The reasoning dist hash is
  identical in all three results files. No RA_* flag was set (`raEnv: {}`), as in both baselines.
- **Run:** `run-h3.ts --k 5 --seed 4000 --task h3-todo-heavy,rw-9 --cell-timeout-sec 180 --budget-sec 585
  --start-margin-sec 100`, one results file per tier. qwen3:14b runs through the act-or-answer ablation's
  `scripts/run-h3-extra.ts` wrapper (same `contextTier: local` registration as its baseline). Every preflight was
  clean; one refusal (another session's Ollama client) was waited out. Traces:
  `packages/benchmarks/benchmark-traces/h3-merged-fixes/` (local, gitignored).
- **Baselines:** qwen3:4b and cogito:8b use `head-{tier}.json` from the v0.20 HEAD run (seed 2000, code before all the
  fixes). qwen3:14b uses `Ablations/2026-12-02-act-or-answer-retry-seeded/results/off-qwen3-14b.json` (seed 3000,
  k=3, code `b92bf2837`: it already has the owed-call drain and refused-stall fixes, so on that tier only the
  `20d13bf67` fixes are measured). Seeds differ from both baselines, so pairs are ordinary Bernoulli pairs.
- **Cells:** `h3-todo-heavy` carried the false veto on finished work (cogito:8b), a refused repeat and the
  pending-batch rule. `rw-9` carried the early stop with a named untried route (cogito:8b). Not run: `rw-2` (evidence
  truncation, no fix merged), `rw-7` (qwen3:4b hits the 180 s cell cap from thinking runaway in 4 of 5 cells, which
  drowns any signal), and the run-budget check (`e40a1f5d1`: no H3 cell sets a budget; its runtime pins cover it).

## Results

| tier | baseline solved | after solved | accuracy lift (paired) | harness reasons after | false success (phantom artifact) |
|---|---|---|---|---|---|
| cogito:8b | 6/10 | 6/10 | +3.3pp ±22.0 | `stall-after-work` 1 | 1 |
| qwen3:4b | 10/10 | 9/10 | -8.3pp ±16.7 | none (the loss is `model:had-evidence-wrong-output`) | 0 |
| qwen3:14b (no-harm tier) | 6/6 | 9/10 | -0.9pp ±19.8 | none (the loss is `model:had-evidence-wrong-output`) | 0 |

All moves are within noise. No tier shows a harness-attributed loss from the fixes.

## Per-fix verdicts (`h3/verdict.ts --mechanism`)

| fix | mechanism key | cogito:8b | qwen3:4b | qwen3:14b |
|---|---|---|---|---|
| finished files are not reported as a failed run (`20d13bf67`) | `deliverable_decision:pass@` | NO-CHANGE as printed; fired 0/10 to 3/10; run status contradicts the grade 2 to 0 | INERT (0/10) | INERT (0/10) |
| early stop waits for a named untried route (`20d13bf67`) | `decision:tool-failure-redirect@untried-route` | INERT (0/10) | INERT (0/10) | INERT (0/10) |
| owed call drained at the iteration cap (`ddb823aed`) | `pending_batch:pass@owed-call` | INERT (0/10) | INERT (0/10) | not measured (in baseline) |
| refused iterations are not model stalls (`ddb823aed`) | none of its own; precondition `repetition_guard:block` | INERT (precondition 1/10 to 0/10) | INERT (0/10) | not measured (in baseline) |

Reading the finished-files row: `verdict.ts` targets reasons on failed cells, and `harness:false-veto` on this task
sits only on graded-pass cells, so it prints NO-CHANGE. The fix's own target is the "run status contradicts the grade"
count, which went 2 to 0 while the fix fired in 3 of 10 runs. The fix works on cogito:8b; that is one tier, so it is
not a cross-tier KEEP.

The untried-route fix never fired: on these seeds no rw-9 run reached two identical failed calls. The cogito:8b
failures tried the URL once and then abstained with an invented table (model).

## Frontier re-check (gemini-3.5-flash, MCP probe)

`frontier/`: the small-model-regression probe (`../2026-12-02-small-model-regression/scripts/probe.ts`), local mock
Notion MCP server and canned tools, so zero external-service writes. Spend $0.699 (6 runs, from `run-cost-finalized`).
Baseline: `results-fix2` frontier rows.

| arm | before | after | harness reasons before → after |
|---|---|---|---|
| `mcp-discover` | 1/3 | 3/3 | `tool-call-dropped` 1 → 0 (plus `environment:budget-cap` 1 → 0) |
| `mcp-auto` | 2/3 | 2/3 | `stall-after-work` 1 → 0 |

- Owed-call drain: `pending_batch:pass@owed-call` fired 0/6, so it is INERT here. No run reached the cap with an owed
  call, and the gain cannot be credited to it.
- Refused-stall hold: `repetition_guard:block` fired in 3 of 6 runs, and all 3 passed. Before, the one run with that
  block failed as a stall. The direction is right, but there is no event for the hold itself and n=3, so the read is
  IMPROVED-probable, not FIXED.
- The one `mcp-auto` failure is the model's: the verifier refused "3.2%" and "3.5%", which appear only in the model's
  own Notion write arguments, never in a tool result. The page with those figures was already written.

## New finding: a refused write mints an artifact (pre-existing)

A `file-write` refused by `write_before_read_guard` (`ok:false`, "Not written") still records an `artifact` ledger
entry and marks the requirement `satisfied`. `refuseGuardedCall` builds the refusal observation with
`success = !isGuardHardFailure(...)` (`packages/reasoning/src/kernel/capabilities/act/guard-refusal.ts:51`), and
`deriveArtifactEntries` mints an artifact for any successful observation of a file tool
(`packages/reasoning/src/kernel/ledger/artifact-projection.ts:74`). `deliverableEvidenceVerified` then reads every
declared file as landed. cogito:8b `h3-todo-heavy` run 1 (seed 4001) ended `success` with 2 of 6 files correct
(score 0.33). Counts: 2 false successes in 120 v0.20 HEAD cells, 1 in these 30. The finished-files fix trusts the
same check, so the defect reaches more exit paths now.

## Instrument changes (harness-warden packages)

- `packages/trace/src/activity.ts`: new activity keys `guard:<g>:pass@<why>` (a passed guard with a recorded
  `cause`, or a `chosen` deliverable other than `model-final`), `decision:<type>:<patchKind>` (controller
  interventions) and `decision:<type>@untried-route`. All three read 0 on the baseline cells. Before this, the
  owed-call drain, the finished-files answer and the untried-route redirect left no activity key, so `--mechanism`
  would have read each as INERT.
- `packages/benchmarks/src/preflight-provenance.ts`: `raEnv` records a value only when it is a boolean or a number.
  Paths and free text record `<set>`, and secret-looking names record `<redacted>`.

## Files

- `after-{cogito-8b,qwen3-4b,qwen3-14b}.json`: 10 cells per tier.
- `frontier/results.jsonl`, `frontier/mock-logs/`: frontier probe rows (traces local only).
