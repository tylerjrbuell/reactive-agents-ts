---
type: harness-report
status: complete
created: 2026-12-02
tags: [spike, zero-token, answer-vs-evidence, grounding, had-evidence-wrong-output, nudges, cogito, qwen3]
---

# Answer-vs-evidence spike: can a deterministic check catch `model:had-evidence-wrong-output`?

**Owner:** harness-warden. **Question:** before anything is built, how many runs in the top failure class
(`model:had-evidence-wrong-output`, the run had the evidence and still delivered a wrong output) would a
deterministic check flag from the trace alone, and how often would that check fire on passed runs (the
never-hinder test)? **Method:** zero tokens, no model calls. Script:
[spike.ts](2026-12-02-answer-vs-evidence-spike/spike.ts). Run it from the repo root:

```
bun wiki/Research/Harness-Reports/2026-12-02-answer-vs-evidence-spike/spike.ts --json --runs
```

## Verdict: REWORK

- **The detector clears the bar.** At search level L1p (defined below), the check fully flags 8 of 23 cogito:8b
  failed runs in this class at the release HEAD. That is a 13.3pp upper ceiling. It also had **0 check-error fires
  on 192 passed runs** across all three tiers, qwen3:14b included (0 of 34).
- **The rescue is the gap.** Both rescue paths we can measure today are near zero on cogito:8b:
  - Asking the model to re-derive the value: cogito:8b got the mean right in 1 of 35 required-tools runs, across
    every local H3 corpus.
  - Sending the compute to `code-execute`: no cogito:8b run in these corpora ever computed a value with it (0 of 35).
- **Only one rescue clears 5pp:** the harness computes the table profile (column sums, means, counts, per-group
  stats) and puts it in the mismatch message. That reaches 8.0pp on cogito:8b if 60% of flagged runs then copy
  the right value. Nothing in the corpus anchors that 60%.
- **Next step: a live ablation, not a build-out.** Build the detector plus the computed-profile message as one
  mechanism. Then let ablation-warden measure the rescue rate with qwen3:14b as the no-harm arm.
- **qwen3:4b gains at most 1.7pp, qwen3:14b 0pp.** Their failures in this class are not visible in the numbers
  (see the class table).
- **A cheaper, better-anchored lever came out of the spike:** finding F1, the blind write on qwen3:14b. It is worth
  8.3pp on qwen3:14b, with a deterministic fix.

GO rule used: ceiling ≥5pp on cogito:8b, **and** qwen3:14b check-error fires ≤5% of its passed runs. A fire on a
number that really is wrong does not count against the rule, even when the grader passed the run. It is listed
separately below.

## Corpus

| corpus (`packages/benchmarks/benchmark-traces/`) | tiers | runs |
|---|---|---|
| `h3-release-head` (HEAD `ef7bd581b`, seed 5000) | qwen3:4b, cogito:8b | 60 + 60 |
| `h3-release-head-14b` | qwen3:14b | 36 |
| `h3-v020-head`, `h3-merged-fixes` (earlier v0.20 heads, for N) | all three | 70 + 70 + 10 |

The class counts match the release-head README: 11 runs on qwen3:4b, 23 on cogito:8b and 4 on qwen3:14b.
"HEAD" means the first two rows. "ALL" means all four rows.

## The check (what a mechanism could compute without the grader)

- **Deliverable:** the final answer plus the last successful `file-write` content per path. Code files are
  excluded.
- **Deliverable numbers:**
  - Every number not glued to an identifier (`SKU-003`, `out-2.txt`), date or time.
  - Integers 0-10 and bare years are skipped as low information.
  - Tolerance is half a unit of the printed precision. Trailing zeros widen it: `$4,600` is ±50.
- **Observations:** every tool result plus the task text.
  - The recorder stores a ~500-char `[file-read result — compressed preview]` in `tool-call-end.result`, even
    when the model's message held the full text. The spike recovers the full content from the task fixtures:
    0 results were unrecoverable.
  - Harness notices inside results (`[Already done … step 37 …]`) are stripped.
- **Search levels.** A deliverable number is *flagged* when no value at the level matches it:
  - **L0:** literal values only.
  - **L1:** L0 plus scale factors (×2, ×½, ×100, ×0.01) plus table aggregates. Aggregates are, for each numeric
    column: sum, mean, count, min, max and median. They are also computed per group of each low-cardinality column
    (≤12 values) and per pair of such columns.
  - **L1p:** L1 plus one binary operation (+, −, ×, ÷, ratio %, % change) over the aggregates and the literals
    that sit outside tables. Raw table cells are not operands.
  - **L2:** L1p with raw table cells as operands too.
- **Labels:** the grader's failed checks name the decisive deliverable numbers. They are used only to label runs,
  never by the check.
  - **b:** a decisive number is not derivable (a compute or aggregation error).
  - **a:** the number is derivable but bound to the wrong key.
  - **omission:** no decisive number in the deliverable.
  - **selection:** the check judges a choice: the cause, list membership or a verdict.
  - **code:** rw-7 test failures.
  - **grader:** a format miss by the grader.
  - The run gets its hardest failed check.

## Class of the failed runs (HEAD, run level)

| tier | runs in class | b compute | a wrong key | c fabricated | omission | selection | code | grader |
|---|---|---|---|---|---|---|---|---|
| qwen3:4b | 11 | 1 | 1 | 0 | 2 | 6 (rw-2 ×5, rw-3) | 1 | 0 |
| cogito:8b | 23 | 9 (required-tools ×5, plan-only ×3, todo-heavy) | 2 (rw-3) | 0 | 3 (rw-3) | 4 (rw-2 ×2, plan-only ×2) | 5 (rw-7) | 0 |
| qwen3:14b | 4 | 0 | 0 | 0 | 0 | 2 (rw-2) | 1 (rw-7) | 1 (rw-9) |

Class c (fabricated) does not appear here. Invented numbers land in `model:fabrication-vetoed` instead (the
runtime verifier refuses them), or in grader-passed rw-6 runs (see false fires).

What sits behind each class:
- **rw-2:** every run, on every tier, ran the discount red herring. The numbers they print are right; the cause
  is wrong.
- **rw-3:** the model reasons over only the first rows. "Engineering salaries range from $120,000 to $136,200" is
  the five Senior Engineer rows. When a salary claim appears, it is never the Engineering average.
- **qwen3:14b rw-9:** the run wrote `market_cap` as a JSON key, and the grader's `/market\s*cap/` misses it. This is
  a grader false fail.

## Flag rate, ceiling and false fires (HEAD)

"Decisive" = at least one decisive number flagged. "Fully" = every failed check of the run is a flagged value, so
correcting the values would solve the run. "Fires on passed" = passed runs with any flagged number. "Chance" =
share of ±3-10% perturbations of grounded numbers in passed runs that still match by chance. It is the inverse of
detection power on new data.

| tier | level | decisive | fully | fires on passed | of which check errors | chance |
|---|---|---|---|---|---|---|
| qwen3:4b | L0 | 2/11 | 2/11 | 20/42 | most (computed values) | 5.3% |
| | L1 | 1/11 | 1/11 | 6/42 | 5 (`1343` = 412 + 931 on h3-exact-value), plus rw-3 "2.61", unclear | 7.8% |
| | **L1p** | 1/11 | 1/11 | **0/42** | 0 | 31.5% |
| | L2 | 1/11 | 1/11 | 0/42 | 0 | 32.6% |
| cogito:8b | L0 | 13/23 | 10/23 | 11/30 | most | 0.0% |
| | L1 | 12/23 | 8/23 | 7/30 | 5 (`1343`); the other 2 are real errors | 2.1% |
| | **L1p** | 11/23 | **8/23** | **2/30** | **0** | 25.0% |
| | L2 | 9/23 | 6/23 | 2/30 | 0 | 25.0% |
| qwen3:14b | L0 | 0/4 | 0/4 | 12/25 | most | 18.2% |
| | L1 | 0/4 | 0/4 | 4/25 | 3 (`1343`), plus rw-3 "33%/$112,000", unclear | 24.9% |
| | **L1p** | 0/4 | 0/4 | **0/25** | 0 | 50.4% |
| | L2 | 0/4 | 0/4 | 0/25 | 0 | 50.9% |

- **ALL corpora at L1p:** cogito:8b 13 of 41 fully flagged (10.0pp of 130 runs). qwen3:4b 1 of 20. qwen3:14b 0 of 5.
  Fires on passed runs: 5/64, 1/94 and 0/34. All six are real wrong numbers.
- **The 2 cogito:8b fires on passed HEAD runs are real errors the grader does not check:**
  - rw-6 run 4 invents timings (123 ms, 89 ms). This is the grader false pass from the release-head README.
  - rw-9 run 0 reports BTC market cap $13.47T. The observation says 1.347e12. SOL is $790B against 79e9.
  - A fire here would trigger one corrective model call that makes the output more correct.
- **L1p is the operating point.** L1 has check errors on capable tiers: a sum of two read values (`1343`) and
  percent claims. L2 loses 2 more real flags on cogito:8b, because raw cells give the search enough operands to
  match anything.
- **Detection on new data is weaker than these counts.** A wrong value within ±10% of the right one escapes 25-50%
  of the time at L1p.
- **The 8 fully flagged cogito:8b runs:** h3-required-tools ×5 (the `mean.txt` values 21.35, 20.42, 20.31, 20.37 and
  21.31 against 21.83) and h3-plan-only ×3 (`totalUnits` 455, 372 and 391 against 461). In all 8 the right value is
  a whole-column aggregate (mean of `temp`, sum of `qty`) that the check already computes.
- **Partial flags:**
  - plan-only run 2 is wrong on `totalUnits` and on the low-stock list.
  - rw-2 run 0 prints `$253,400`, but its cause is also wrong.
  - In todo-heavy run 2, 68 and 36 are flagged, but 32 matches by chance.

### Ceiling per tier (HEAD, L1p, pp of all runs in the tier)

| tier | fully flagged | upper (every flag rescued) | prose re-derive turn | compute routed to `code-execute` today | computed-profile feedback (assumed 0.6) |
|---|---|---|---|---|---|
| qwen3:4b | 1/60 | 1.7 | ~1.7 (unaided mean correct 29/29) | 0 | 1.0 |
| cogito:8b | 8/60 | 13.3 | **0.4** (unaided mean correct 1/35) | **0** (0/35 runs computed a value) | **8.0** |
| qwen3:14b | 0/36 | 0 | 0 | 0 | 0 |

The rescue paths per class:
- **b (compute):** computed-profile feedback. The `code-execute` route is closed for now, see F2.
- **a (wrong key):** needs a keyed claim check. Example: "Engineering … average salary $132,000" checked against
  the Engineering group mean. The bare-number check cannot see it.
- **c (fabricated):** the always-on measurement guard already handles it for the final answer.
- **omission, selection, code:** no number to check, so no rescue from this lever.

The anchors come from every local `h3*` corpus (`requiredToolsAnchor` in the script output). There, cogito:8b's
`code-execute` calls in required-tools all failed: wrong relative path (the sandbox runs in `/tmp`), `require` of
a CSV, or Python run as JS in older corpora.

## Evidence truncation

The question: did the decisive value reach the model only through a preview the curator had cut, before the turn
that produced the deliverable? (The curator is `curator-decisions.ts:60`: a 1,200-char budget on a 32k window.)

| scope | qwen3:4b | cogito:8b | qwen3:14b |
|---|---|---|---|
| HEAD | 0/60 | 2/60 | 0/36 |
| ALL | 1/130 | 4/130 | 0/46 |

- Every case is rw-2, and every one failed. None called `recall` before the deliverable turn.
- The preview showed 16 of the 45 CSV rows. The rows that show the TV stock-out were cut: day 2 after `ORD-0019`
  and all of day 3.
- **None of the runs in this class had a cut before their deliverable turn.** Truncation does not explain this
  class.
- 2 of the 5 cut runs are attributed `harness:evidence-truncated`. The other 3 are attributed
  `model:fabrication-vetoed`, though the model invented figures it could not see (see F3).

## Prose nudges that fired, with compliance

Compliance means the model call that saw the guidance line did what the line asked. This is not causal: no
corpus ran without these nudges. All four corpora are pooled. "Backstop" is what else in the harness acts on the
same condition, read from the guard and gate events.

| guidance (rendered under `Guidance:` unless noted) | backstop | qwen3:4b | cogito:8b | qwen3:14b |
|---|---|---|---|---|
| "Required tool calls are satisfied … give your final answer now" | none, prose only | 97/97 | 78/94 | 37/37 |
| parallel-tool-hint (system nudge, once per run; compliance = any call with ≥2 domain tools) | none, prose only | 36/100 runs | not injected | 18/37 runs |
| "Now call X …" / "Your next step: call X" | none until the exit gate | 44/66 | 57/85 | 13/13 |
| "Research context is sufficient … do NOT search again" | none, prose only | | 2/2 | |
| "Recovery required: prior tool path failed (X). Retry X …" | grounded terminal gate redirect | **1/11** | **6/14** | **0/5** |
| "REQUIRED tools not yet called: X" | exit gate | | 27/56 | |
| "Grounding required … Call X now" | exit gate | | 35/51 | |
| "Required tool quota not met" / "NOT called despite reminders" | exit gate, quota stop | | 4/11 | |
| "Your answer above is the content of ./F … call file-write" | artifact requirement | 4/4 | 22/27 | 6/6 |
| "Loop detected …" | stop after warning 2 | 1/1 | 15/21 | |
| "Duplicate gather detected …" | `duplicate_guard` replays the result | | 14/20 | |

Candidates to soften or delete:
- **"Recovery required"** is the weakest line: 7 of 30 complied. Its `signal-effect` events read `ignored` 53 of
  53 times on cogito:8b. The gate behind it acts anyway, so the text adds tokens without moving the model.
- **The three prose-only lines** ("final answer now", "next step: call X", parallel-tool-hint) need an ablation
  before deletion. Their compliance may be what the model would do unprompted.
- **"REQUIRED tools not yet called"** got 27 of 56 on cogito:8b, and the exit gate already enforces it.

## Other findings

- **F1: blind final write on qwen3:14b, 3 of 3 h3-required-tools runs (8.3pp of the tier).**
  - What happens: the model writes `mean.txt` = `0.00` (or `0`) in the same model call as its first read of
    `readings.csv`, then never rewrites it. Its final answer states the correct 21.83.
  - Why the guard misses it: the write-before-read guard (`packages/reasoning/src/kernel/capabilities/act/batch-read-first.ts:41-53`)
    covers only paired inputs (`notes-N.txt` → `out-N.txt` via `pairedOutputForInput`). One input feeding a derived
    output is not paired.
  - Across the 4 corpora this exact pattern appears in these 3 runs only. Attribution reads them as
    `model:evidence-not-gathered`.
  - Two deterministic fixes, either one sufficient:
    - Widen the guard: refuse a declared-artifact write composed in the round that first reads the task's input.
    - Cross-check the final answer's number against the artifact it claims to have written.
- **F2: the `code-execute` compute route is closed in these corpora.**
  - `tool-call-end.ok` is `true` on results that read `[Code execution failed: …]`: 10 cogito:8b and 5 qwen3:4b
    calls in required-tools.
  - The sandbox cwd is `/tmp`, so `./readings.csv` fails (`packages/tools/src/skills/code-execution.ts:88`).
  - Any "route the compute to code" rescue needs the workspace path handled first.
- **F3 (instrument, mine):** two problems in harness-warden's own packages. Proposals only; nothing changed here.
  - (a) `tool-call-end.result` keeps a preview, not the observation the model saw. A trace-only re-check needs the
    fixture or the result store.
  - (b) The attribution ranks `model:fabrication-vetoed` above `harness:evidence-truncated`. 3 rw-2 runs invented
    figures after the curator cut the rows that held the real ones.
- **F4 (where the mechanism should live):** one home already exists.
  - `validateNumericGrounding` in `packages/reasoning/src/kernel/capabilities/verify/evidence-grounding.ts:397` is
    opt-in through `.withGrounding()`. It checks `$` amounts only, with literal matching, on the final answer only.
    Its retry text in `think-guards.ts:543` is the prose re-derive path, which is anchored at about 0 on cogito:8b.
  - The rework extends that function: all numbers, L1p derivation, artifact contents, and a computed profile in
    the retry message. It does not add a second grounding check.

## Limits

- The labels come from the grader's own checks, and the rw-3 and rw-2 decisive numbers are picked by section or
  sentence heuristics.
- The "fully flagged" set is small: 8 runs on 2 tasks.
- The computed-profile rescue rate is an assumption, not a measurement.
- The recorder caps request text at 2,000 chars, so "the model saw the full result" holds for the turn that
  produced the deliverable, but is unverifiable past the cap.
