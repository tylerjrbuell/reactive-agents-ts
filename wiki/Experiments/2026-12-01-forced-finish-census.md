---
type: experiment
status: complete
created: 2026-12-01
tags: [experiment, census, termination, exit-gate, answer-turn, low-delta, stall, early-stop, progress]
---

# Forced-finish census: do finishing mechanisms fire while a run is still progressing?

Date: 2026-12-01. Read-only, zero tokens: no package code changed, no live model runs. Corpus: every trace in `~/.reactive-agents/traces` modified in the last 30 days (1,772 files, 1,776 run segments, 293 runs with at least one fire, 869 fires). The scripts are scratch (not committed): `census.ts` writes one record per fire, `agg.ts` builds the tables, `at.ts`/`at2.ts` inspect answer turns.

**Hypothesis (owner, 2026-12-01).** Each finishing mechanism uses its own idea of "progress", often not an evidence-based one. A run that is still working gets forced to its answer turn. The model then calls a tool, which is refused and the run fails, or it says it is done while work is left. One shared evidence-progress signal would remove this whole class.

## Verdict

**Partly refuted.** The progress definitions do differ. But only two soft guards fire during evidence progress at a meaningful rate: `low_delta_guard` (8 of 17 fires) and the RI near-cap early stop (25 of 66). `stall_deliverable` fired during progress 0 times in 73 fires. `loop_resolution` did so 11 times in 87.

The symptom in the brief has a different general cause. The exit gate decides that **only the answer is left** (`answerOnly`, which withholds tools on the next turn) from the compiled contract alone. In 69 of 80 answer-turn runs the contract held only the floor requirement ("answer"), so `answerOnly` was trivially true. The gate never consults the run's other records of unfinished work: open todo rows, actions the task asks for that never landed, and failed writes that were never recovered.

Outcomes of the 81 answer turns:

- In 21 the model called a tool. Every one of those runs failed (20) or abstained (1).
- In 18 the model replied in text while its own todo list still had open rows. The run ended `success`, with work left.

The budget answer turn already uses a stronger "tool work is settled" test (`toolWorkSettled`). So two definitions of "only the answer is left" exist side by side. The defect class sits on that axis (what is left), not on the progress axis.

The largest source of "finished while progressing" is not a guard at all. It is the **iteration cap**: 50 `max_iterations` handoffs came during progress, and those runs ended partial or failed. That is budget sizing, and a progress signal cannot fix it.

## Method

- **A fire** is any of the following:
  - a `guard-fired` event from `low_delta_guard`, `stall_deliverable`, `dispatcher_early_stop`, `ri-early-stop`, `loop_resolution`, `required_tool_quota`, `zero_evidence_stand_down` or `budget_answer_turn`;
  - an `exit_gate` disposition of a non-model proposal (`deny-once`, `handoff`, `accept`, `deferred-*`);
  - an answer turn, meaning a `harness-signal-injected` event with origin `exit-gate-answer-turn` (the think call sent with tools withheld).
- **Evidence progress** means a `tool-call-end` with all four properties:
  - `ok: true`;
  - the tool is not a META tool and not a HARNESS pseudo tool (`META_TOOLS` / `HARNESS_PSEUDO_TOOLS` from `@reactive-agents/core`);
  - the result is not a no-op and not harness-authored (it does not start with `⚠️`, and no ledger `tool-result` marks it `harnessAuthored`/`refused`);
  - its (tool, args) identity is new in the run.

  Artifacts are ledger `artifact` entries. This mirrors the progress arbiter (`assess.ts:361`). On the same windows, its per-fire verdict agrees with the harness's own `assessment.evidenceDelta > 0` in 636 of 869 fires.
- **Windows** are measured in passes, and each kernel think call (`llm-exchange`, purpose `think`) starts a pass. `iteration-exit` exists in only 740 of 1,772 files, so it cannot be the boundary.
  - **W1** starts at the second-to-last think call before the fire. It covers the most recent completed act plus the current pass up to the fire.
  - **W2** goes back one more pass.
  - **True stall** means no evidence in the last 3 or more completed passes, with the run at pass 3 or later.
- **Baseline.** Fix the window, then ask how often any pass boundary in the same runs shows progress. W1 is 75.6% and W2 is 86.3% over 2,458 pass boundaries. A mechanism that reads progress well should fire well below this rate. A blind one fires at about this rate.
- **Outcome class** of the run:
  - `success-clean`: `run-completed.status=success`, no work-left marker, and the grader passed if one exists;
  - `success-work-left`: success, but some work-left marker is present;
  - `partial`, `failed` and `abstained` come from `outcome.status`;
  - `no-completion` means the run has no `run-completed` event.

  The work-left markers are:
  - `outcome.outstanding` is non-empty;
  - the last `todo` result still has open rows;
  - a non-meta tool failed and never succeeded in the run;
  - a tool call was made on an answer turn.

**Instrument fault found and fixed before the numbers below.** The first pass counted harness-authored duplicate-guard replies ("⚠️ You have already called web-search 4 times") as evidence. They arrive as `ok: true` tool-call-ends. With that fault, `stall_deliverable` appeared to fire during progress in 44% of fires. After the fix the figure is 0%, which matches its own code. The earlier pass also used `iteration-exit` as the window boundary, and that collapsed the windows to the whole run in older traces. Both faults inflated the "during progress" rates. See [[feedback_instrument_before_conclusion]].

## Each mechanism's definition of progress (code)

Line numbers refer to the working tree at `67c7aafc4`. `exit-gate.ts` has uncommitted edits from another session (the answer-turn re-ask); the line numbers include them.

| Mechanism | What it counts as progress / not-done | Where |
|---|---|---|
| `low_delta_guard` | **Token delta.** A pass with `tokens - prevTokens < tier threshold` (local 300, mid 500, large 700, frontier 1000) increments the streak. Two in a row from iteration 3 propose an exit. Successful new evidence resets the streak only under the long-horizon profile or `REACTIVE_AGENTS_EVIDENCE_DELTA_RESET=1`. The guard is declined while a required tool is missing or a declared deliverable is unproduced. | `turn-guard-operations.ts:250-283`; `guard-adapters.ts:45` (`evidenceResetActive`), `:72` (`nextLowDeltaCount`); `tier-guards.ts:42-70` |
| `stall_deliverable` | **New deliverable candidates** (`countDeliverableCandidates`: successful, non-harness tool observations). A meta-only pass holds the count. New `evidenceDelta` also resets it, but only under the long-horizon profile. The threshold is 2 passes (4 with RI active), from iteration 2, only while `status === "thinking"`. | `turn-guard-operations.ts:497-525`; `guard-adapters.ts:141` (`nextStalledCount`), `:119` (`isMetaOnlyPass`); `deliverable.ts:379` |
| `dispatcher_early_stop`, entropy branch | **Entropy trajectory.** Two "converging" scores at or below the calibrated threshold. No evidence check at all. It stands down only in the `synthesize` phase, which is long-horizon only. | `reactive-intelligence/src/controller/early-stop.ts:29,43-56` |
| `dispatcher_early_stop`, near-cap branch | **Entropy shape plus this pass's evidence.** Within 2 iterations of the cap with a flat, oscillating or converging shape, it stops unless `progressedThisPass` is set (`assessment.evidenceDelta > 0` for the current pass only; S2a). A stand-down is logged as `ri-early-stop` `block`. | `early-stop.ts:66-93`; `reactive-observer.ts:278` |
| `dispatcher_early_stop`, tool-failure escalation | **None.** The second `tool-failure-redirect` fire escalates to an early stop, whatever the run does between the two fires. | `reactive-intelligence/src/controller/handlers/tool-failure-redirect.ts:25` |
| `dispatcher_early_stop` grace | Before honoring the stop, the run gets one grace turn if stored evidence was never read back. | `iterate-early-stop-seam.ts:54` |
| `loop_resolution` | **Per pattern.** (a) The same tool with the same args N times, unless results vary. (b) The same thought repeated with no action. (c) N thoughts with no action; any action resets. (d) N same-name calls with no substantive result, via the arbiter. (e) `evidenceDelta == 0` for N iterations while work remains. So (d) and (e) are evidence-based; (a), (b) and (c) are shape-based. | `loop-detector.ts:220-245` (a), `:261-280` (d), `:285-318` (b), `:338-352` (c), `:358-375` (e) |
| `zero_evidence_stand_down` | `evidenceDelta == 0` for 2 consecutive passes while work remains. | `iterate-assessment-seam.ts:180-189` |
| Exit gate `accept`/`deny-once`/`handoff` | **Outstanding work**, not progress. The `outstanding` list holds contract-blocking items (declared required tools, unmet delivery conditions, unbacked claimed actions), the answer gap, and refused answer-turn work. Inferred actions with heuristic basis are advisory only. A re-denial uses write-coverage progress (`writesSatisfied` since the last denial), and only when `writeCoverage` is on. | `exit-gate.ts:312-331` (`outstandingItems`), `:353` (write progress), `:540-563` (`disposeExit`); `contract-outstanding.ts:56,76` |
| Answer turn (tools withheld) | `answerOnly = classified.blocking.length === 0`: no contract-blocking item. Open todo rows, requested-action tools and unrecovered failed writes are **not consulted**. | `exit-gate.ts:750,771`; `reason/answer-turn.ts:23` |
| Budget answer turn | `toolWorkSettled`: there is validated evidence, no contract-blocking item, **and** `requestedActionTools(task, tools, succeeded)` is empty. This is stronger than `answerOnly` above. | `budget-answer-turn.ts:101-109` |

This makes five progress currencies: tokens, deliverable candidates, entropy, arbiter evidence (assessment), and contract outstanding. There are also two definitions of "only the answer is left". The shared currency already exists: `RunAssessment.evidenceDelta` (`assess.ts:361`), which goes through the one progress arbiter. Today only loop (d)/(e), `zero_evidence_stand_down` and near-cap S2a read it on every path. `low_delta` and `stall` read it only under the long-horizon profile.

## Fires during progress, per mechanism

Columns:

- **W1**: fires with new evidence in W1, out of all fires.
- **Rate vs baseline**: the W1 rate among fires in runs that ever produced evidence, compared with the baseline W1 rate at that run's pass boundaries.
- **Harmful**: fires during W1 progress whose run did not end `success-clean` or `abstained`.
- **True stalls**: fires after 3 or more passes with no evidence.

| Mechanism (all outcomes) | Fires | W1 | Rate vs baseline | Harmful | True stalls |
|---|---|---|---|---|---|
| `low_delta_guard` | 17 | **8** | 67% vs 75% (blind) | **7** (partial 4, no-completion 2, work-left 1) | 4 |
| `stall_deliverable` | 73 | 0 | 0% vs 65% | 0 | 23 |
| `dispatcher_early_stop`, near-cap | 66 | **25** | 61% vs 70% (blind across 2 passes) | 6 (5 handoffs: partial 4, failed 1; 1 accept with work left) | 14 |
| `dispatcher_early_stop`, entropy-converging | 6 | 1 | 20% vs 58% | 0 | 2 |
| `dispatcher_early_stop`, tool-failure escalation | 11 | 0 | 0% vs 56% | 0 | 5 |
| `loop_resolution`, all patterns | 87 | 11 | 16% | 7 | **46** |
| ... (d) no-new-evidence | 47 | 8 | 33% vs 70% | 6 | |
| ... (a) repeated-tool-call | 22 | 2 | 15% vs 74% | 0 | |
| ... (c) consecutive-thoughts | 8 | 0 | n/a (runs with no evidence) | 0 | |
| ... (e) evidence-staleness | 7 | 0 | 0% | 0 | |
| `budget_answer_turn` | 8 | 5 | 63% vs 79% | 2 | 0 |
| `zero_evidence_stand_down` | 5 | 0 | n/a | 0 | 2 |
| `required_tool_quota` | 4 | 0 | n/a | 0 | 1 |
| Answer turn (tools withheld) | 83 (81 excluding `test-model`) | 12 | 19% vs 68% | 6 | 24 |
| Exit gate `handoff`, `max_iterations` (cap) | 87 | **50** | 57% | partial 16, failed 21, no-completion 3 | 6 |
| Exit gate `handoff`, soft guards | 84 | 12 | | | |
| `ri-early-stop` `block` (S2a stand-down) | 123 | 98 | 84% (as designed) | n/a | 7 |

Reading the table:

- **`low_delta_guard` is the only soft guard that is blind to progress.** Its W1 rate is the baseline rate, and 7 of its 8 fires during progress ended non-clean. All its fires come from mimo-v2.6 (7) and bonsai-2:27b (1). These are local and terse models, which is the tax the 2026-07-26 misfire test pinned. Its evidence-based reset exists already, gated behind the profile/env var (`guard-adapters.ts:45`).
- **Near-cap early stop checks only the current pass.** In 25 fires the previous pass produced evidence and the current pass had not acted yet: the stop lands between think and act, so `progressedThisPass` is false. 19 of the 25 were `accept` and ended `success-clean` (bonsai 8, qwen3:4b 5, gemma4 2, haiku 2, gemini 2), at a cost of at most 2 iterations. Only 6 were harmful. This is low priority, but the window is wrong for the same reason as low_delta.
- **`stall_deliverable` and `loop_resolution` already measure evidence** and fire well below the baseline. They hold the most true-stall catches (23 and 46), and neither may be weakened.
- **The cap is the largest during-progress finisher.** 50 of its handoffs came during progress, ending failed in 21 and partial in 16. No progress signal fixes the cap. That calls for budget sizing or a continuation (durable resume).

Model concentration: mimo-v2.6 accounts for 351 of the 869 fires. The model table for during-progress soft-guard fires (W1): mimo 16, bonsai-2:27b 12, gemma4:e4b 5, qwen3:4b 5, others at most 2 each. 10 fires come from `test-model` traces in 2 runs, which is noise.

## The answer turn: where the brief's symptom actually comes from

There were 81 answer turns in 80 runs, excluding `test-model`.

| Model reply on the tools-withheld turn | Todo state at the time | Run outcome | Count |
|---|---|---|---|
| text | no open rows | success-clean | 27 |
| text | todo rows open | **success-work-left** | **18** |
| read-tool call (web-search, file-read, ls, recall, notion list, spawn-agent, ...) | any | **failed 12, abstained 1** | 13 |
| write-tool call (notion update/create, write, send, shell-execute) | any | **failed 8** | 8 |
| text | other | work-left 5, partial 4, failed 3, no-completion 1, abstained 1, clean 1 | 15 |

- **A tool call on an answer turn is fatal: 20 of 21 such runs failed and 1 abstained.** The share of answer turns spent on a tool call does not depend on progress: 10 of 39 with W2 progress, against 13 of 42 without. These counts come from the census detector, which also counts `tool-gate` refusals, so they are slightly broader.
- **Answer turns are granted while the model's own plan has open rows.** 33 of 81 answer turns had open todo rows. Only 1 of those 33 ended `success-clean`.
- **The contract is floor-only in 69 of 80 answer-turn runs.** The only requirement is "answer"; there are no deliverables or actions. Example: Cortex mimo run `01M8QX2AECZ0V4WW7K6A5YNHNW`, task "...then create a new Notion page with the markdown report in it". The contract held one requirement (`answer`), the gate's outstanding list was the answer gap alone, `advisory: []`, and the answer turn withheld tools. The model called `notion_notion-create`, which was refused, and the run failed. In `01M8QWXED494HFJ79WQFB7EPB8` the same thing happened with `notion-update-page`.
- **Literal "Done." replies are rare.** No answer-turn run ended with output under 40 characters. In this corpus, false success shows up as `success` with open todo rows, not as a bare "Done.".

**General cause.** `answerOnly` (`exit-gate.ts:750`) asks whether the contract blocks anything. It should ask whether any of the run's evidence of unfinished work is open. The contract compiler rarely records actions, and inferred actions are advisory by design (`contract-outstanding.ts:56`), so `answerOnly` is true by default. The run already holds better signals: open todo rows, `requestedActionTools` (used by `toolWorkSettled`), and failed non-read calls that were never recovered.

The uncommitted answer-turn re-ask in the working tree (`unresolved-tool-call.ts`, `exit-gate.ts` `refusedAnswerTurnWork` / `answerTurnReaskDue`) treats this downstream. It re-asks after the refused call. It does not stop the gate from withholding tools while work is open.

## Recommendation: one shared work state, two inputs

One function, read by every finisher, built from data the run already has:

1. **`evidenceProgress`**: `assessment.evidenceDelta > 0` in the **current or previous pass**, a 2-pass window. This is the arbiter currency (meta, harness-authored and repeated-identity results excluded). The 2-pass window is required because the soft stops fire after think and before act. A current-pass-only check, like near-cap S2a, misses all 25 near-cap during-progress fires.
2. **`workOpen`**: the union of
   - contract-blocking items;
   - open todo rows;
   - `requestedActionTools` not yet succeeded;
   - non-read tool calls that failed and were never recovered;
   - refused answer-turn work.

   The first three already exist as separate functions.

Who must consult it:

| Consumer | Change | Effect in this corpus |
|---|---|---|
| `low_delta_guard` | Do not accrue the streak when `evidenceProgress` holds. Make the existing reset (`nextLowDeltaCount`) default on every path. | Removes 8 of 17 fires, 7 of them harmful. Keeps all 4 true-stall catches, because a true stall has no evidence in W1 by construction. |
| Near-cap early stop | Read `evidenceProgress` over 2 passes, not `progressedThisPass` alone. | Removes 25 of 66 fires (6 harmful, 19 benign; each continued run costs at most 2 iterations). Keeps 14 true-stall catches. |
| Exit gate `answerOnly` and `toolWorkSettled` | One predicate: only the answer is left exactly when `workOpen` is empty. A deny-once with open work keeps its tools and names the open items. | Of 81 answer turns, at least 33 had open todo rows; with requested-action and failed-write checks the count is likely higher. Those turns keep their tools. The 33 include 10 of the 21 fatal tool-calls-on-answer-turn and all 18 success-with-open-todo runs. The other 11 fatal calls had no open todo, so they need the requested-action or failed-write inputs (example: the Notion runs). Needs a live A/B; zero-token numbers bound the effect but do not prove lift. |
| `stall_deliverable`, `loop_resolution`, `zero_evidence_stand_down` | No change to their progress inputs (already evidence-based). Optionally make stall's evidence reset default to match. | Do not weaken: 23, 46 and 2 true-stall catches. |
| Entropy-converging and tool-failure escalation | No change (1 of 6 and 0 of 11 during progress). | |

**Must not be removed:**

- `loop_resolution` holds the most true-stall catches (46).
- `stall_deliverable` (23).
- `dispatcher_early_stop` (22 true stalls; 24 of its non-progress fires ended honestly `abstained`).

Removing `low_delta_guard` outright would lose 4 true-stall catches. Whether stall or loop would also catch those 4 is not measured. Gating it on evidence keeps them.

**Not in scope of a progress fix:** the 50 cap handoffs during progress. That is budget sizing or a resume continuation, and belongs to a separate decision.

## Caveats

- Outcome classes are heuristic. "Work left" uses todo rows, failed-and-never-recovered tools and gate outstanding lists. Grader verdicts exist for few runs.
- The corpus is mostly Cortex chat runs plus bench cells. It is skewed to mimo-v2.6 (40% of fires) and to local models.
- `low_delta_guard` has small n (17). Its finding matches the 2026-07-26 misfire pin, but n=17 is not a lift estimate.
- `evidenceDelta` and this census's instrument disagree on 233 of 869 fires. The causes are identity normalisation and ledger iteration labels. The direction of every verdict above holds under either signal: the `assessΔ1` column in the scratch output tracks W1.
- No ablation was run, so every number above is observational. Any change from the recommendation needs before/after on at least 2 tiers ([[harness-improvement-loop]]).
