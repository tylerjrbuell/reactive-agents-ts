---
type: research
status: complete
created: 2026-12-10
tags: [rax-diagnose, accuracy, p7, trace, instrument]
---

# P7: how often does `rax-diagnose cause` name the right cause?

P7 is the program check that the diagnosis a builder reads is right ("improve" meaning (a): tracing shows where a run went wrong). Zero tokens: recorded traces only. Supersedes the method-only draft of 2026-12-05 (main checkout, untracked), whose labelling rule is reused below.

## Version tested

`packages/diagnose` and `packages/trace` source on branch `fasttrack/p7-diagnose-accuracy` (from `dev` at `7afab4072`), with the cohort skipped-line change described in "Instrument change".

## Sample (fixed before any label or any `cause` output)

Eligible: trace files with exactly one `run-started`, provider and model not `test*`, and an end other than `success` via `end_turn` / `final_answer` / `llm_end_turn`. Strata are raw trace fields only: end kind (`run-completed` status + `terminatedBy`, `run-aborted` `causeClass`, `run-paused`, or no end), the last `terminal_decision` guard's `authority`, and whether `run-completed.error` is set. Order within a stratum is FNV-1a of the file path.

1. **In-repo set (durable):** `wiki/Research/Harness-Reports/**` (273 eligible, 26 strata). First case of every stratum, plus the second case of strata with ≥10 runs.
2. **Home supplement:** `~/.reactive-agents/traces` strata with ≥5 runs that have no in-repo case (14 strata), first case each. These files are not in the repo and retention can prune them; their run ids and labels are in `2026-12-10-p7-diagnose-cause-accuracy/labels.json`, the traces are not copied (they can hold user content).
3. **Healthy controls:** the 7 `packages/benchmarks/golden/*.jsonl` fixtures (expected label `none`). Eligibility removes every clean success, so without these false alarms are never measured.

## Labelling rule (reused from the 2026-12-05 draft, points 1 to 7)

1. Ground truth comes from raw trace events, printed as a compact card per case (end event and error, `terminal_decision` metadata, non-pass guards, tool-call results, last `verifier-verdict`, `eval-graded`, last model text). No `cause` output and no `packages/trace/src/cause*.ts` rule is read before a label is written; only the one-line meanings in `cause-description.ts` are the vocabulary.
2. One primary label from the `FailureCause` set, optionally one co-cause when two causes are both truly present.
3. Each label has a one-line evidence pointer.
4. A case whose raw events do not determine a cause is excluded and counted, not scored.
5. Scoring of `cause=<X>`: **exact** (X = primary), **partial** (X = co-cause, or same family as primary; families: A outside stop {provider-error, timeout, user-stop, aborted, paused, incomplete-trace, budget-cap, strategy-error}; B never acted or declined {never-engaged, satisfiability-abstain, plan-posture-veto}; C tool trouble {tool-protocol, tool-failure, wrong-tool-arg}; D loop or stall {stall-after-work, stall-no-progress, loop-after-work, bookkeeping-loop}; E verdict vs status {verifier-reject, terminal-mislabel, wrong-answer, ungrounded-success, success-with-warning}), **none** (X is `unexplained` / `undetermined`, or `none` on a failed run), **wrong** (anything else).
6. Each case is tagged `trivial` (the cause is stated in the end event's error or `terminatedBy`) or `inferred`.
7. No tuning: scored once; no diagnose rule changes on the basis of this set.

## Decision rule (written before measuring)

`cause` is **good enough** for P7 when all of these hold on the scored (non-excluded) cases:

- **G1** exact+partial rate, Wilson 95% lower bound ≥ 0.70.
- **G2** wrong rate ≤ 0.10 (point) and its Wilson 95% upper bound ≤ 0.25. A confident wrong answer is worse than "unexplained".
- **G3** exact rate on `inferred` cases alone ≥ 0.60 (point). Trivial cases cannot carry the verdict.
- **G4** healthy controls: 7 of 7 read `none` or `success-with-warning` (no false alarm).
- **G5** instrument: every run in the measured corpora whose `run-completed` line was dropped by the loader is either flagged by the cohort report (`skippedLines`) or is not labelled `incomplete-trace`. Zero silent cases.
- **Per cause:** a cause with ≥4 labelled cases needs recall ≥ 0.75 (point). Causes with <4 cases are reported as counts, with no verdict. Precision is reported unweighted; the sample is stratified, so it is not the corpus precision.

Any failed gate gives **not yet**, with the misdiagnosed cases and ranked fixes.

Deviations from the 2026-12-05 draft: `strategy-error` is added to family A (the draft left it out), and the draft's 20% held-out labelling pass was not run. There was one labeller (the harness-warden agent), with no second labeller, so the labels carry one reader's judgment.

## Instrument change

D4 (`6901db518`) made `parseTrace` drop lines that fail their per-kind schema and count them on `Trace.skipped`. Before this change only single-run `cause` printed that count. Now:

- `packages/trace/src/replay.ts` adds `sumSkippedLines` (`SkippedLineTotals`: `total`, `traces`, `byReason`).
- `packages/diagnose/src/lib/cohort.ts` adds `loadCohort`, the one directory loader that `cause --all` and `attribute --all` share. It counts skipped lines over every file it loads, including files dropped for holding no run event, so a run that lost all its run lines is still counted.
- `cause --all` and `attribute --all` print `skipped   N trace line(s) not loaded, so not in this diagnosis: <reason>=<n>, ...`, through the one renderer that single-run `cause` and `attribute` also use. With `--json` they carry the cohort `skippedLines` totals (`total`, `traces`, `byReason`), and each run whose file lost lines carries its own `skippedLines`. Single-run `attribute` now names skipped lines too. The text line leaves out `duplicate-seq`, because each one is a second copy of an event that did load. `--json` keeps the raw counts.
- Tests: `packages/diagnose/tests/cohort-skipped-lines.test.ts` (a schema-invalid `run-completed` and an unparseable stray file, checked in `--json` and in text) and `packages/trace/tests/sum-skipped-lines.test.ts`.

Skipped lines across the measured corpora (`cause --all --json`):

| Corpus | Runs | Skipped lines (files) | By reason | `run-completed` dropped |
|---|---|---|---|---|
| `wiki/Research/Harness-Reports` | 610 | 3,442 (189) | not-an-event 3,243 (all in 184 files with no `run-started`, so non-trace JSONL), invalid-json 185, `schema:entropy-scored` 14 | 0 |
| `packages/benchmarks/golden` | 7 | 13 (4) | `schema:entropy-scored` 13 | 0 |
| `~/.reactive-agents/traces` | 5,056 | 17,450 (26) | duplicate-seq 17,388 (re-flushed sinks, deduped as designed), `schema:decision-evaluated` 31, `schema:intervention-suppressed` 31 | 0 |

The schema skips are older traces, not bad lines. 4 of the 7 golden fixtures have `entropy-scored` events with no `sourcesPresent`. Nine home runs have `decision-evaluated` events with no `reason`, and `intervention-suppressed` events with `reason: "savings-below-cost"`, a value producers no longer emit. Today those events are silently missing from any reader of those traces (fix 7).

## Results

53 cases: 32 in-repo, 14 home, 7 golden. 2 were excluded (#4: empty task and no model call; #12: every tool call succeeded, but the status is failure and the only error is `|`). That leaves 44 scored failure cases and 7 controls. Per-case rows are in `labels.json`, and the scorer output is reproduced below.

| Gate | Measured | Bar | Result |
|---|---|---|---|
| G1 exact+partial | 32/44 = 73% [58, 84] | lower bound ≥ 70% | **fail** |
| G2 wrong | 5/44 = 11% [5, 24] | ≤ 10%, upper ≤ 25% | **fail** (point) |
| G3 exact, inferred cases only | 7/26 = 27% [14, 46] | ≥ 60% | **fail** |
| G4 healthy controls | 6/7 | 7/7 | **fail** (#51, see below) |
| G5 dropped `run-completed` | 0 in 5,673 runs; skips now reported | 0 silent | pass (vacuous: the risk did not occur in these corpora; the unit test covers it) |

Other rates: exact 17/44 = 39% [26, 53], with trivial cases at 10/18 = 56%. "No cause named" (`unexplained`, or `none` on a failed run) is 7/44 = 16%.

**`decisive` does not mean right.** All 5 wrong answers were `decisive`. Of the 32 decisive cases, 14 were exact (44%). The 12 `probable` cases were never wrong, but 7 of them named no cause.

Per cause (exact recall over labelled n; exact precision over predicted n; unweighted, stratified sample):

| Cause | Recall | Precision | Verdict (n ≥ 4) |
|---|---|---|---|
| satisfiability-abstain | 0/6 | 0/0 | **fail** |
| tool-failure | 3/4 | 3/7 | pass (recall) |
| tool-protocol | 2/4 | 2/3 | **fail** |
| budget-cap | 0/3 | 0/1 | n < 4 |
| never-engaged | 0/3 | 0/2 | n < 4 |
| stall-after-work | 2/3 | 2/5 | n < 4 |
| wrong-answer | 1/3 | 1/1 | n < 4 |
| provider-error | 2/3 | 2/2 | n < 4 |
| loop-after-work | 2/2 | 2/2 | n < 4 |
| wrong-tool-arg | 0/0 | 0/3 | predicted only |
| unexplained | n/a | 0/5 | predicted only |

The remaining causes had 1 to 2 cases each and are in the scorer output.

**Verdict: not yet.** G1 to G4 fail, as does the per-cause bar for `satisfiability-abstain` and `tool-protocol`. `cause` gets the family right about three times in four. It names the exact cause on read-the-run cases about one time in four, and its confident labels are where its wrong answers are.

Limit: all 7 controls are `provider: test` fixtures, and #19 is the only real successful run in the set. False alarms on real successful runs are still unmeasured.

On G4: golden #51 reads `stall-after-work`. That run ended `success` with a harness-assembled answer (verifier: not model-authored). The label written before measuring was `success-with-warning`, so by the rule this counts as a false alarm. It is arguably a fair reading, so G4 is the weakest of the four failures.

## Misdiagnosed cases

| # | Run id (set) | Label | `cause` | Why |
|---|---|---|---|---|
| 5 | 01M7RQJ98NZR3ZRGCW3ZB1SAVD (repo) | budget-cap | wrong-tool-arg | First "failure" is a duplicate-call notice the harness served instead of a re-run (`42 [Already done — do NOT repeat...`, `ok:false`, 0 ms). Any later different success then satisfies `wrong-tool-arg`. |
| 6 | 01M7RPVNB00KB8K81B2HSZHSC1 (repo) | budget-cap | tool-failure/repeated-identical-call | Two harness duplicate notices in a row read as a failing tool. |
| 27 | 01M7R9G1XCT7Q03N4T3EY04NVW (repo) | stall-after-work | tool-failure/repeated-identical-call | Same: the tool calls were deduped, and the tool itself never failed. |
| 36 | 01M8T4JR5RKGACQCZARYR0CW0K (home) | budget-cap | wrong-tool-arg | One recovered `todo` argument error outranks the run-ending iteration cap. |
| 3 | 01M4VNMDK64RASRA0EVX4VJ8A6 (repo) | satisfiability-abstain | tool-protocol | A `consecutive-thoughts` strategy switch (prose decline, no tool calls) is read as unresolvable tool calls. |
| 0 | 01M64BH51PT5ANC0ARRJ62WCTC (repo) | terminal-mislabel | none | `status=success` at `max_iterations` with the verifier rejecting, read as a healthy run. |
| 14 | 01M4VNGHSVV5KD0NJSXR0F40E8 (repo) | ungrounded-success | none | Claims a Slack message was sent with no Slack tool. The tool-claim rule needs the task to name a tool. |
| 16, 29, 34, 37, 40 | 01M7R92Q1AF2DBBF5HYARA98FB, 01M7RBAZZY381WNS4TRZZGC5MX (repo); 01M7T8KG3QR7113PSMP61AW49P, 01M6RN6C6F09JDBMKBWFX497F9, 01M93ANQ0P1SYNZ8G21X092Z47 (home) | various | unexplained | #16: honest decline after one ENOENT. #29: `required_tool_quota`. #34: code-action sandbox errors with no `tool-call-end` events. #37: answer with no file read. #40: web-search blocked by tool-gate five times, then a loop stop. |
| 44 | 01M7T8WM0QKDQKJEHKJA5563QX (home) | user-stop | aborted | `run-aborted` causeClass wins over the terminal decision's `authority: user-stop`. Counted as partial. |
| 15, 26, 39 | (repo, repo, home) | satisfiability-abstain | tool-failure / plan-posture-veto | Honest declines (eval passed with `abstainExpected` on #15 and #26) read as tool faults or a posture veto. Counted as partial. |

## Ranked fixes

Rule 7 (no tuning on this set) holds. No `cause` rule was changed here. Each fix needs a held-out set before its effect is claimed.

1. **One "harness replaced this call" predicate** (trace, harness-warden; producer flag, reasoning-warden). The kernel serves duplicate and refused calls as `tool-call-end ok:false`. That happens at `packages/reasoning/src/kernel/capabilities/act/guard.ts:424`, `:502` (`DUPLICATE_REFUSAL_TAG`), `:837`, and `packages/reasoning/src/kernel/capabilities/act/batch-read-first.ts:50`. Attribution half-knows this (`packages/trace/src/attribution-facts.ts:189`, `REPETITION_NOTICE`, which matches only the `⚠️` form). `cause` does not know it at all (`packages/trace/src/cause.ts:579` `ruleToolFailure`, `:612` `ruleWrongToolArg`). Boundary fix: the producer marks a replaced call in `tool-call-end`, and one trace predicate serves both readers. 3 wrong (#5, #6, #27).
2. **`wrong-tool-arg` is too loose and ranks too high** (`packages/trace/src/cause.ts:612`). It fires on any failure followed by any different success, ahead of stall, verifier and budget rules. Its meaning needs the same tool retried with different arguments, and it should not override the guard that ended the run. Its predictions were 0/3 precise (#5, #31, #36).
3. **A `consecutive-thoughts` switch is not a tool-protocol failure** (`packages/trace/src/cause.ts:557`). Require unresolved tool-call evidence (`tool_call_extracted` unresolved). 1 wrong (#3), and it is `decisive`.
4. **Honest decline has no home.** `satisfiability-abstain` (`packages/trace/src/cause.ts:376`) recalled 0/6. A run that abstained after its needed input was missing should read as an abstention, not a tool fault. The ontology may need "declined after trying" as a sub-cause.
5. **Shrink `unexplained`** (5 cases): map `terminatedBy=required_tool_quota` to `never-engaged`, and map tool-gate-blocked loops to `stall-no-progress`. Code-action runs emit no `tool-call-end` (#34), which is a producer gap for reasoning-warden.
6. **Success-status contradictions read as healthy** (#0, #14): `success` at `max_iterations` with a rejecting verifier should be `terminal-mislabel` (`packages/trace/src/cause.ts:389`). A success claim with no tool call at all should not need a named tool. Also, a `run-aborted` whose terminal decision says `user-stop` should read `user-stop` (#44).
7. **Old-trace schema drift** (trace, harness-warden): `packages/trace/src/event-schemas.ts:367` requires `sourcesPresent` (and the newer `entropy-scored` fields). `decision-evaluated` requires `reason`, and `intervention-suppressed` rejects `savings-below-cost`. Decide between optional fields with readers that handle absence, or re-recording the golden fixtures. Either way, the golden fixtures should load clean.
8. **Confidence calibration:** with 1 to 6 landed, re-measure whether `decisive` earns its name. Today it carries every wrong answer.

## Scorer output

Case paths are in `2026-12-10-p7-diagnose-cause-accuracy/sample.json` (index `i` matches `labels.json`). To re-run the measurement after a fix, run this from the repo root:

`bun wiki/Research/Harness-Reports/2026-12-10-p7-diagnose-cause-accuracy/scripts/score.ts`

It runs `analyzeCause(loadTrace(path))` per case, which is what `cause <path>` does for a single-run file, and reports any home case that retention has pruned. `scripts/select-and-cards.ts` re-draws the sample and prints the raw-event labelling cards.

```
scored=44 excluded=2
exact 17/44 = 39% [26, 53]
exact+partial 32/44 = 73% [58, 84]
none 7/44 = 16% [8, 29]
wrong 5/44 = 11% [5, 24]
inferred exact 7/26 = 27% [14, 46]; inferred exact+partial 18/26 = 69% [50, 83]
trivial exact 10/18 = 56% [34, 75]
golden controls ok (none|success-with-warning): 6/7; exact 5/7
```

## Addendum (2026-12-10): fixes 1 and 7 landed (branch `fasttrack/trace-replaced`)

**Fix 1.** Trace `tool-call-end` now carries `replaced`, `notExecuted`, `failureKind` and `initiator` from `ToolCallCompleted`. One predicate answers "replaced call?": `replacedReasonOf` / `isReplacedCall` in `packages/trace/src/replaced-call.ts`. It reads the `replaced` field first. For older traces it falls back to matching the notice text, in `result` and then in `error`: `⚠️ You have already called`, `⚠️ BLOCKED: …`, `⚠️ … already ran successfully…`, `Not written: …` and `[Already done — do NOT repeat.`. A missing tool is not matched.

How the readers use it:
- `cause`: `ruleToolFailure` (`all-calls-failed`, `repeated-identical-call`) and `ruleWrongToolArg` leave replaced calls out. `policy-denied` still reads every call.
- Attribution:
  - `executedOk`, `gatheredBefore` and `evidenceBefore` treat any replaced call as not run.
  - A call's fate is `notice` only for a replaced call that served no content; a duplicate replay counts as `ran`.
  - `refusal-counted-as-repeat` keys on the reason `repetition-guard`.

No other rule was changed.

**Fix 7.** Decision rule, written before choosing: a field a later writer added is filled at load only when the writer (`normalize.ts`) derives or defaults it from data the old line already has, using the same function. Any other field becomes optional only if every reader handles its absence; otherwise the trace is re-recorded.

All four `entropy-scored` fields pass this rule. `sourcesPresent` is derived from `sources`. `confidence`, `trajectoryShape` and `modelTier` take the writer's defaults for an absent field. The fill happens in `packages/trace/src/legacy-lines.ts`, called by `parseTrace`, so the event type and its readers are unchanged. Re-recording was rejected: the goldens detect drift, and a re-record rewrites all of them. The golden fixtures now load with no skipped lines (7/7; 13 lines were skipped before). The `decision-evaluated.reason` and `intervention-suppressed` (`savings-below-cost`) drift is still open. It appears only in home traces, and neither case passes the fill rule.

**Before/after** (`rax-diagnose cause|attribute --all --json`, same corpora):

| Corpus | `cause` changed | `attribute` changed | Skipped lines |
|---|---|---|---|
| golden (7) | 0 | 0 | 13 → 0 |
| repo (610) | 14: 7 `wrong-tool-arg` and 7 `tool-failure/repeated-identical-call`, all now `budget-cap` | 1: #27 `environment:tool-failure` → `environment:budget-cap` | 3,442 → 3,428 |
| home (5,058) | 4: `wrong-tool-arg` → `budget-cap` | 4: 3 `model:wrong-tool-arg` → `environment:budget-cap`; 01M6YZ1Q `harness:evidence-missing` → `harness:stall-after-work` | unchanged |

In every changed `cause` run, the first "failure" was a harness notice. 01M6YZ1Q changed for a different reason: its four duplicate replays stacked `[Already done` notes, and those replays had been read as the latest evidence and found absent. The run ended at `stall_deliverable`.

One test pin moved: attribution test I6. The divergence for `out-1.txt` now points at the turn whose write ran (seq 885). Before, it pointed at a duplicate replay that wrote nothing (seq 939).

The P7 scorer rerun gives exact 19/44 and wrong 3/44 (before: 17 and 5). Cases #5, #6 and #27 are no longer wrong. This is in-sample: the fix was chosen from these cases, so it is not an accuracy claim until a held-out set is scored.
