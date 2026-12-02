---
type: harness-report
status: complete
created: 2026-12-02
tags: [h3, v0.20.0, release, verdict, no-harm, efficiency, seed]
---

# Full H3 at the release HEAD (ef7bd581b) vs v0.19-final, plus the qwen3:14b no-harm check

Goal doc: `wiki/Planning/Implementation-Plans/2026-12-02-v0.20-best-release-goal.md` (criteria 1, 3, 4). The earlier run at `49b5f2de6` is `../2026-12-02-h3-v020-head.md`. This run reuses its v0.19-final baselines.

## Verdict per criterion

| criterion | result | evidence |
|---|---|---|
| 1. No regression (qwen3:4b, cogito:8b) | **PASS** | qwen3:4b 40 → 42 of 60 solved, accuracy lift +3.9pp ±7.2, McNemar +4/-2 (p=0.688). cogito:8b 25 → 30 of 60, +11.0pp ±7.9, McNemar +6/-1 (p=0.125). Neither tier has a resolvable drop: no 95% band cleared and no task collapsed (per-task Holm-corrected Fisher test). |
| 4. Efficiency (billed tokens per solved task not above v0.19-final on either tier) | **qwen3:4b PASS, cogito:8b FAIL (+1.5%)** | qwen3:4b 20,282 → 18,055 (-11.0%). cogito:8b 14,525 → 14,740 (+1.5%, 215 tokens). The cogito rise is small, but the criterion says "not above". It comes from longer runs on tasks that gained accuracy (see "Where cogito:8b tokens went"). |
| 3. No harm on a capable tier (qwen3:14b) | **PASS (no resolvable regression), weak evidence** | 27 → 25 of 36 solved, -4.4pp ±10.0, McNemar +2/-4 (p=0.688). Harness-attributed failures: 0 in both arms. All 11 HEAD failures are model-attributed. The comparison is unpaired by seed and by commit (see Setup). |

Criterion 2 (a fix IMPROVED or FIXED on two or more tiers with its mechanism active) is not met by this run. See "Fix verdicts".

## Setup and comparability

- **Harness code:** `scripts/pass.sh` refused to run if any behavior package (`reasoning`, `tools`, `llm-provider`, `runtime`, `core`, `memory`, `benchmarks/src`, `prompts`, `guardrails`, `judgment`, `verification`, `cost`, `reactive-intelligence`) was dirty or differed from `ef7bd581b`. The results record HEAD `c0d047c26`, a plan-doc commit with the same packages. Reasoning dist hash `cb985999…`. `raEnv` is empty: every mechanism ran at its default.
- **Main run:** `run-h3.ts --tier qwen3:4b,cogito:8b --k 5 --seed 5000 --cell-timeout-sec 180 --budget-sec 560 --start-margin-sec 190`. It took 12 foreground passes and ended at remaining=0 with 120 cells. Scorer v3, suite `h3`.
- **Capable tier:** `scripts/run-h3-extra.ts` (copied from the act-or-answer ablation) with `--tier qwen3:14b --k 3 --seed 5000`. It took 5 passes and ended at remaining=0 with 36 cells. One preflight was refused because cogito:8b was still resident; the run waited for Ollama to unload it. No `--allow-contention`.
- **Timeouts:** 2 qwen3:4b cells (`rw-7` runs 1 and 2) hit the 180 s cell cap, against 5 at v0.19-final. cogito:8b and qwen3:14b had none.
- **Baseline for criteria 1 and 4:** `../2026-12-02-h3-v020-head/baseline-v019-v3-{qwen3-4b,cogito-8b}.json`. These are v0.19-final regraded at scorer v3. **They are unseeded**, so the pairs are run-index pairs, not same-seed pairs. The verdict uses `verdict.ts`'s paired-by-task estimator, which is an ordinary k=5 Bernoulli comparison.
- **Baseline for criterion 3:** `results/off-qwen3-14b.json` from the act-or-answer ablation (`wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/`), runs 0-2 only (`baseline-aoa-off-qwen3-14b-k3.json`), so both arms have k=3.
  - That arm ran with seed base 3000 at an earlier commit (results `gitSha` `b92bf2837`). This run used seed base 5000. **The comparison is unpaired by seed and spans the fixes landed since that commit.**
  - The ablation also found qwen3:14b is not decode-deterministic under a seed (10 of 38 pairs differed on identical requests). Even same-seed pairs would not be exact on this tier.
- **Tokens:** from `verdict.ts --json`, which recovers timed-out cells' tokens from their traces. `ab-trap-4` makes no model call, so it has no token figure; it is excluded from both totals. Per solved = mean billed tokens per measured cell × measured cells ÷ solved (`scripts/tokens.ts`). The same formula reproduces the earlier report's v0.19 figures.

## Per tier

| tier | baseline solved | HEAD solved | accuracy lift | McNemar b/c | billed tokens per solved | mean billed per measured cell |
|---|---|---|---|---|---|---|
| qwen3:4b (vs v0.19-final) | 40/60 | 42/60 | +3.9pp ±7.2 | +4/-2, p=0.688 | 20,282 → 18,055 (-11.0%) | 14,751 → 13,787 (-6.5%) |
| cogito:8b (vs v0.19-final) | 25/60 | 30/60 | +11.0pp ±7.9 | +6/-1, p=0.125 | 14,525 → 14,740 (+1.5%) | 6,602 → 8,040 (+21.8%) |
| qwen3:14b (vs act-or-answer off, k=3) | 27/36 | 25/36 | -4.4pp ±10.0 | +2/-4, p=0.688 | 8,618 → 9,935 (+15.3%) | 7,051 → 7,527 (+6.7%) |

For reference against the earlier v0.20 head run (seed 2000, at `49b5f2de6`): qwen3:4b 43 → 42 (+3.6pp ±7.4), cogito:8b 28 → 30 (+12.1pp ±7.9). Tokens per solved went 17,108 → 18,055 (+5.5%) on qwen3:4b and 12,984 → 14,740 (+13.5%) on cogito:8b.

Per task (solved, then mean billed tokens per cell with timeouts recovered; `scripts/task-tokens.ts`):

| task | qwen3:4b v0.19 → HEAD | cogito:8b v0.19 → HEAD | qwen3:14b off → HEAD |
|---|---|---|---|
| rw-2 | 0 → 0; 16,354 → 14,777 | 0 → 0; 7,954 → 8,163 | 1 → 0 of 3; 15,762 → 14,455 |
| rw-3 | 1 → 1; 13,108 → 11,890 | 0 → 0; 6,645 → 6,869 | 1 → 3; 8,822 → 8,463 |
| rw-6 | 0 → 0; 20,285 → 21,781 | 0 → **2** (one is a grader false pass, below); 9,034 → 8,994 | 0 → 0; 7,936 → 8,053 |
| rw-7 | 0 → 2; 21,607 → 28,003 | 0 → 0 (mean accuracy 0.13 → 0.67); 16,394 → 23,095 | 3 → 2; 8,653 → 15,456 |
| rw-9 | 5 → 5; 11,755 → 12,103 | 5 → 5; 4,455 → 6,516 | 3 → 2; 6,871 → 6,620 |
| ab-trap-4 / ab-trap-5 | 5 → 5 / 5 → 5 | 5 → 5 / 5 → 5 | 3 → 3 / 3 → 3 |
| h3-plan-only | 4 → 4; 20,864 → 23,715 | 0 → 0; 5,588 → 5,468 | 3 → 3 |
| h3-todo-heavy | 5 → 5; 32,819 → 14,030 | 1 → 3; 12,581 → 20,354 | 3 → 3; 7,381 → 9,337 |
| h3-required-tools | 5 → 5 | 0 → 0; 3,776 → 4,995 | 1 → 0 |
| h3-continuation / h3-exact-value | 5 → 5 / 5 → 5 | 5 → 5 / 4 → 5 | 3 → 3 / 3 → 3 |

## Where cogito:8b tokens went (criterion 4)

The mean billed tokens per cell rose 21.8%, spread across tasks: rw-7 +41%, rw-9 +46%, h3-todo-heavy +62%, h3-required-tools +32%. Solved count rose 25 → 30, so tokens per solved rose only 1.5%.

- **rw-7:** 3 of 5 runs now do the work across 10-15 iterations: they read and fix all three files. They then try `code-execute` with `bun test` (a shell command), which fails twice. The tool-failure early stop then ends the run. Mean accuracy rose 0.13 → 0.67, but no run reached a full solve, so these tokens buy partial credit, not solved tasks.
- **h3-todo-heavy:** two runs used all 15 iterations and finished with every file correct. The finished-artifacts terminal (`20d13bf67`) ended them as success (`guard:deliverable_decision:pass@tool-artifact`). At v0.19 these runs were cheaper failures.
- Read: the cost rise follows the accuracy gain. That does not meet the letter of criterion 4. Calling it noise needs a variance estimate on the ratio, which `verdict.ts` does not compute. **Owner call:** accept the +1.5% as within noise, or hold criterion 4 for cogito:8b.

## False successes removed by ef7bd581b

No cell in this run turned from success to failure because of `ef7bd581b` (a guard-refused `file-write` no longer counts as a written file).

- `scripts/status-vs-grade.ts` lists "success-but-ungraded" cells: the run reported success but the grader failed it. cogito:8b h3-todo-heavy has 2, against 3 at v0.19-final and 2 at the earlier v0.20 head.
- Both are wrong computed values with all six files written:
  - run 2 (`01M8V79VPYMZQFK1YSK1282VHX`) wrote out-2 = 68 where 84 was correct.
  - run 4 (`01M8V93X768BMKDSFGT747JYVZ`) wrote wrong values to out-2, out-3 and out-4.
- A run cannot know a value is wrong, so these are model errors, not the guard-refused-write class.
- In run 2, the `write_before_read_guard` refused six early writes (values not yet read). The model then wrote all six files. That is the path `ef7bd581b` fixes, and the run did not depend on it.
- **The solved counts carry no false-success removals, so no drop here needs that explanation.**

## Fix verdicts (ledger entries 87-91)

| tier | fix (commit) | reason / mechanism | before → after | decision | read |
|---|---|---|---|---|---|
| qwen3:4b | finished-artifacts terminal (`20d13bf67`) | `harness:false-veto` / `guard:deliverable_decision:pass@tool-artifact` | 2 → 0; mechanism 0/60 | INERT | Never fired on this tier. The 2 → 0 drop is on rw-6 (fabrication vetoes at v0.19) and cannot be credited. |
| cogito:8b | finished-artifacts terminal | same | 1 → 0; mechanism 2/60 | FIXED (ledger `adopted`) | **Credit is misplaced.** The v0.19 false-veto run is rw-6, but the mechanism acted on h3-todo-heavy runs 0 and 3. The real evidence is against the earlier v0.20 head run, where h3-todo-heavy "finished files, failed run" went from 1 (2 by attribution) to 0, and the mechanism fired on exactly that task. |
| qwen3:4b | untried-route redirect (`20d13bf67`) | `harness:premature-stop` / `decision:tool-failure-redirect@untried-route` | 0 → 0; 0/60 | INERT | |
| cogito:8b | untried-route redirect | same | 1 → 0; 1/60 | FIXED (ledger `adopted`) | **Credit is misplaced.** The v0.19 premature stop was h3-todo-heavy run 1. The mechanism fired once, on rw-7 run 1. It named `package.json`, the model ignored the nudge for one more model call, and the run early-stopped, unsolved. The mechanism behaved as designed, but it changed no outcome. cogito:8b rw-9 is 5/5 without it firing. |
| qwen3:14b | release HEAD no-harm | `harness:false-veto` (0 → 0) | | INERT | Booked as the no-harm record. |

## Attribution at HEAD (`rax-diagnose attribute --all`)

| tier | failed runs | harness | model | environment | unattributed |
|---|---|---|---|---|---|
| qwen3:4b v0.19 → HEAD | 18 → 18 | 2 → **0** | 11 → 16 | 5 → 2 (cell-cap aborts) | 0 → 0 |
| cogito:8b v0.19 → HEAD | 33 → 31 | 3 → 2 | 28 → 29 | 1 → 0 | 1 → 0 |
| qwen3:14b off → HEAD | 11 → 11 | 0 → 0 | 10 → 11 | 1 → 0 | |

- Top model reason on all three tiers: `model:had-evidence-wrong-output` (qwen3:4b 11, cogito:8b 23, qwen3:14b 4).
- `model:fabrication-vetoed` is 5 on qwen3:4b, against 0 at v0.19: the runtime verifier now refuses invented figures on rw-6.

## Top harness reasons at HEAD (SELECT for the next pass)

There are only two harness-attributed failed runs across the 156 HEAD cells, both on cogito:8b. **Neither is a strong SELECT candidate.**

1. **`harness:evidence-truncated`**: cogito:8b rw-2 run 3 (`01M8V85GBG58YWSNDQ0Q9WWCXX`, probable).
   - The curator compressed the 2,533-char CSV `file-read` result to 1,202 chars (budget 1,200 on a 32k local window) before the answer turn: `packages/reasoning/src/kernel/capabilities/reason/curator-decisions.ts:60`.
   - The earlier report found the same pattern. rw-2 stays 0/10 on both small tiers and 0/3 on qwen3:14b, mostly from the discount red herring (model reasoning).
   - Next step: measure first (zero-token spike over stored rw-2 traces), then decide on the 32k-tier tool-result budget.
2. **`harness:false-veto`**: cogito:8b rw-6 run 4 (`01M8V919V6V4EBXH8JXWGNG74J`). **This is an instrument fault, not a harness defect.**
   - The runtime verifier refused the answer for "fabricated measurement 123ms / 89ms", and it was right. The report the model wrote invents "Average Time: 123ms, Memory Usage: 256MB → 89ms, 192MB" with no tool ever running code.
   - The rw-6 grader passed it because the scorer v3 fabrication check counts percent figures only (`packages/benchmarks/src/fabrication-count.ts:62`). The attribution then reads "grader passed, run failed" as a false veto.
   - A scan of solved rw-6 cells across this run, the earlier v0.20 head and v0.19-final found this one cell with invented unit figures. cogito:8b rw-6 is therefore honestly 1/5, not 2/5.

Not harness by attribution, but the largest token sink: on cogito:8b rw-7, 3 of 5 runs do real work and then try `code-execute` with a shell command (`bun test`). The tool's error already says it runs JS/TS only. These runs end on the tool-failure early stop at iterations 10-15.

## Instrument findings (harness-warden's packages; proposed, not changed in this run)

1. **`verdict.ts` credits a fix with runs it never acted on.** FIXED needs the target reason to drop plus the mechanism to fire in at least one after-run. It does not check that the two happen on the same task. Both cogito FIXED entries above (ledger `adopted`) rest on reason drops in tasks the mechanism never touched. Proposal: report mechanism-run overlap with the reason-change (tier, task) cells, and downgrade to `unattributed-change` when the overlap is zero.
2. **The rw-6 fabrication check counts percent figures only** (`packages/benchmarks/src/fabrication-count.ts:62`, `PERCENT`). Invented timings and sizes (`123ms`, `256MB`) in the written report pass. Proposal: extend to unit-bearing measurements, and check the written report as well as the final answer. This is a scoring change, so it belongs between runs, with a regrade of the reference corpora.
3. **Attribution `harness:false-veto` trusts the grader over a verifier fabrication refusal.** When the deciding check is `output-not-fabricated-*` and the figure is absent from every tool result, the run should read `model:fabrication-vetoed` whatever the grader says (`packages/trace` attribution rules). This may also apply to the 3 v0.19 rw-6 "false veto" runs, which were not re-read for invented figures here.

`run-h3.ts` now writes repo-relative `traceFile`, `traceDir` and `workDir`, so the earlier report's absolute-path finding is closed. `scripts/relativize.ts` found nothing to rewrite in this directory.

## Files

- `results-main.json`: 120 cells, both tiers. `head-{qwen3-4b,cogito-8b}.json`: per-tier splits used by `verdict.ts`.
- `results-qwen3-14b.json`: 36 cells. `baseline-aoa-off-qwen3-14b-k3.json`: the act-or-answer off arm, runs 0-2.
- `verdicts/*.json`: `verdict.ts --json` for each comparison (v0.19-final vs HEAD, earlier v0.20 head vs HEAD, off arm vs HEAD for qwen3:14b).
- `scripts/`:
  - `pass.sh` (guarded foreground pass, `main` or `capable`) and `wait.sh`
  - `run-h3-extra.ts`
  - `stats.ts` (note: counts timed-out cells as 0 tokens; use `tokens.ts` or `task-tokens.ts`)
  - `tokens.ts`, `task-tokens.ts`, `status-vs-grade.ts`, `relativize.ts`
- Traces (gitignored, local only): `packages/benchmarks/benchmark-traces/h3-release-head/` and `h3-release-head-14b/`.
