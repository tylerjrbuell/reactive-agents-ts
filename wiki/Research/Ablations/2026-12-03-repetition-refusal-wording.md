---
type: ablation
status: complete
created: 2026-12-04
tags: [ablation, repetition-guard, refusal-wording, v0.20.1, no-harm]
---

# Ablation: the repetition guard's refusal now names the repeated target. Verdict: no harm seen; wording effect not measurable here

**Question.** Commit `89c690450` changed the model-visible text of a repetition guard refusal: it now says which target was repeated, how many calls hit it, and the step where the same arguments ran, and it tells the model that a call on a target it has not used still runs. Does the new wording lose solved tasks?

**Decision rule (fixed before measuring).** No tier solves fewer tasks with the new wording. Runs where the guard fires may not need more iterations. Otherwise revert the wording.

## Setup

- **Spike first.** The guard fired in 17 of 675 stored traces, only on `rw-7b`, `rw-7` and `h3-todo-heavy`. A full H3 run would read nothing, so the arms ran only those three tasks.
- **Arms.** `before` at `f142fd496`, `after` at `89c690450` (this also carries the latest-result slot fix). Pinned bench worktrees, seed base 8000, k=6, 18 runs per arm per tier.
- **Tiers.** gemma4:e4b and cogito:8b complete. qwen3:4b was stopped part way (before-arm 4 of 18 runs, after-arm not started): about 70 minutes of GPU time for a no-harm check that cannot see wording.
- **Data.** `2026-12-03-repetition-refusal-wording/results/`.

## Results

| tier | solved before | solved after | read |
|---|---|---|---|
| gemma4:e4b | 10/12 | 11/12 | +2.8pp, within noise (McNemar +1/-0, p=1.0) |
| cogito:8b | 4/12 | 4/12 | no change |

The tool reports `NO-CHANGE` on both. No tier lost a solved task. `rw-7` is outside the lift math (legacy task set) and was not read.

## What this does not show

- The verdict tool reads outcomes and guard activity, not the text of a refusal. A wording effect on what the model does next cannot show up as an activity change; only as an outcome change, and 12 runs per tier cannot see a few points.
- qwen3:4b, where most firings occurred, is unmeasured.
- So the verdict is **no harm seen at small n**, not evidence that the wording helps. The change stays because it carries data the old text hid (target, count, step) and the decision logic is unchanged.

## Instrument defect found on the way

The tool printed "behavior packages f142fd496..89c690450: identical (same harness code)" although `packages/reasoning` differs. `behaviorDiff` ran `git diff` with repo-relative pathspecs from `packages/benchmarks/src`, so nothing matched. Fixed in the same release (`bench-checkout.ts` now runs from the repository toplevel; pinned by a temp-repo test). The mixed-SHA line is printed to stderr and not stored, so earlier verdicts cannot be audited from files; any earlier bench read that relied on that line should be re-checked with `git diff --name-only <a> <b> -- packages/<behavior packages>`.
