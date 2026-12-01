---
type: harness-report
status: complete
created: 2026-12-01
tags: [harness, diagnose, attribution, cause, cortex, instrument]
author: harness-warden
---

# Cortex unattributed-failure reduction (2026-12-01)

**Question.** In the Cortex trace scan of 2026-12-01, `rax-diagnose attribute` left 86 of 423 failed cortex-chat runs `unattributed` (20%). Which of these can a trace-only rule place with the right owner? Which are truly undecidable from the trace?

**Answer.** 70 of the 86 now have a pinned rule. 42 were never failures: they were runs paused at an approval or input gate. The other 28 now have an owner. 16 stay unattributed, each with a stated reason. On the full trace store (4,531 runs, all origins), unattributed fell from 340 to 255.

## Set

- 1,035 files in `~/.reactive-agents/traces/` whose first `run-started` has `origin: cortex-chat`. They hold 1,094 runs, because a reused runId (Cortex Continue / approve) puts several runs in one file.
- Classification is per run segment (`runSegments`), the same way `attribute --all` counts. The brief's sub-class counts (unexplained 26, none 20, ...) joined attribution rows to the cause of each file's last segment. That join is why they differ from the per-run table below.
- The before numbers come from `git archive HEAD packages/trace/src` and reproduce the scan's tally exactly (86 unattributed, 0 differences per run).

## Before and after, by sub-class (same 1,094 runs)

| Sub-class (before) | Runs | What the trace shows | After | Rule |
|---|---|---|---|---|
| `incomplete-trace`, segment ends at a `terminal_decision` with authority `pause` | 42 | Approval (`awaiting-approval`) or `ask-user` (`awaiting-interaction`) pause. The next `run-started` under the same runId resumes it. 41 were earlier segments of multi-run files, and 1 was never resumed. | `not-failed` (cause `paused`) | `ruleIncomplete`, pause branch |
| `incomplete-trace`, no terminal signal | 5 | Process killed or crashed mid-run (two files hold only `run-started` and `contract-compiled`) | unattributed | none: undecidable |
| `unexplained`, `terminatedBy=stop_requested` with a `user-stop` override | 10 | The user pressed Stop; the runtime finalized a partial `run-completed` | `environment:run-aborted` (cause `user-stop/stop-requested`) | `ruleUserStopCompleted` |
| `unexplained`, abstained after shell-policy refusals | 8 | Every real call was refused with `is not in the allowed commands list`, `outside the sandbox` or `is opt-in`; the model then declined honestly | `environment:tool-failure` (cause `tool-failure/policy-denied`, probable) | `ruleToolFailure`, policy branch |
| `unexplained`, plan posture, then a give-up-gate abstention | 4 | Plan mode withheld every work tool, and the give-up gate then failed the plan-mode answer as an abstention | `harness:plan-posture-veto` (sub `give-up-gate`) | `rulePlanPosture` |
| `verifier-reject`, iteration cap or early stop near it, then the handoff synthesis was vetoed | 5 | `exit_gate` handoff from `max_iterations` or from `dispatcher_early_stop` at 9/10, then `deliverable_decision=block` on the harness's own synthesis (`output-is-model-authored` / `handoff-synthesis`) | `environment:budget-cap` | `ruleVerifierReject` defers to `ruleBudgetCap` on a handoff |
| `verifier-reject`, `low_delta_guard` handoff after tool work | 1 | 7 artifacts and growing evidence, then the low-delta stop, a handoff, and a vetoed synthesis | `harness:stall-after-work` | `ruleHarnessFallbackAfterWork` now counts `low_delta_guard` |
| `none` while attribution counts a failure | 4 | `status=success` but `outcome.success=false`, `tolerated` (partial-substantive-output) | unattributed (cause now `success-with-warning/tolerated-partial`, not `none`) | success residual |
| `unexplained`, code-action sandbox errors only | 3 | Errors live only in `ledger-entry` previews (`[CODE-ACTION] Sandbox execution failed: ...`) | unattributed | none: undecidable |
| `unexplained`, other abstentions | 2 | `01M74KREMA`: one web-search returned no results, then the model abstained. `01M7TDTJ9D`: a spawn-agent child could not run `bun` | unattributed | none |
| `verifier-reject`, other | 2 | `01M8QM1ZDF`: a shallow give-up veto after one Notion 400. `01M7TDJF9D` run 3/3: a dropped `shell-execute` at `end_turn`, then a vetoed tool-artifact | unattributed | none |
| **Total unattributed** | **86 → 16** | | | |

Verdict totals for the 1,094 runs: harness 61 → 69, model 62 → 55, environment 213 → 240, unattributed 86 → 16, not-failed 672 → 714.

## Collateral flips (attributed before, relabelled now): 7 runs

Every change in rule order was diffed over all 1,094 runs, and each moved run was read.

- **4 runs moved from `model:never-engaged` to `environment:run-aborted`**: `01M7RZBCXH` (run 2/2), `01M7T08E6M`, `01M7TJ8DFK`, `01M8QKYE59`. The user stopped each run before the model called a work tool. The stop is how the run ended, so the new rule follows the run-aborted `user-stop` precedent (rule 1 outranks every process rule). This is a judgment call: the user may have stopped *because* the model was not engaging. The trace does not record why.
- **2 runs moved from `model:wrong-tool-arg` to `harness:stall-after-work`**: `01M73EY106` and `01M73FK911`. Both had 20+ successful umami calls and one early argument error the model recovered from. `low_delta_guard` then ended the run, and the handoff synthesis was vetoed. The recovered error did not end these runs; the stop did.
- **1 run moved from `model:tool-protocol` to `harness:plan-posture-veto`**: `01M6JE4XGP`. Plan posture showed only `recall` for a write-a-file task, and the give-up gate then failed it.

On the full store, the same flips appear, plus 1 synthetic `test-model` run that moved from `model:bookkeeping-loop` to `model:stall-no-progress` (a low-delta stop with no artifacts).

## The 16 left unattributed, and what would settle each

| Runs | Why the trace cannot decide | Signal that would |
|---|---|---|
| 5 incomplete traces: `01M6HDVBRK`, `01M6QH6BHE`, `01M744FHMC`, `01M7H8K87N`, `01M7S2JC9Z` (run 2/2) | A killed process and a harness crash leave the same trace | A shutdown sentinel: run-aborted written on process exit or Cortex restart |
| 4 tolerated partials: `01M75X0J0B` (delegation-cap), `01M7MWQGTM`, `01M7RW1F72` (run 2/2), `01M7SZJ920` | No check failed; the outcome records `partial` but not what was left undone | The outstanding item on a tolerated outcome |
| 3 code-action sandbox runs: `01M7SZDHSF`, `01M7SZFGGV`, `01M7T8KG3Q` | The trace keeps only the sandbox error text, so the bridge and the generated code look alike. Two of these runs are the `Object.keys(args)` bridge bug, already fixed in 6b551d702 (harness). The third called `image_gen` / `google`, which were never offered (model). | A typed error origin on code-action results (`bridge` or `user-code`) |
| `01M74KREMA` | One failed web-search ("no results; only DuckDuckGo instant answers configured"), then an abstention. One call is not enough to tell a weak search config from a model that gave up early | A grader, or a retry policy outcome |
| `01M7TDTJ9D` | The spawn-agent child declined because it could not run `bun`. The reason is in the child's prose, which the rules do not read | A child-run link: the parent's tool result naming the child runId |
| `01M8QM1ZDF` | The `output-not-shallow-giveup` veto after one Notion `validation_error` (`old_str` did not match) is likely the model's fault. No reason mirrors `model:fabrication-vetoed` for this check, and this check fails in only 5 of the 1,094 Cortex runs (the other 4 already have owners), so no new reason was added | A second instance, then a `model:shallow-giveup-vetoed` reason |
| `01M7TDJF9D` (run 3/3) | `pending_batch` dropped a `shell-execute` at `end_turn`, then the harness shipped a tool artifact that its verifier vetoed. This looks like `harness:tool-call-dropped`, but that rule did not match the turn | Needs a read of the drop path (left for a follow-up) |

## Harness defects these runs point to (for domain wardens)

1. **The give-up gate fires in plan posture** (5 runs, most recent 2026-11-16; fixed in a6f4d7220, see the correction below). `packages/reasoning/src/kernel/capabilities/sense/finalize-result.ts:601` (`gateFires`) has no posture term. Plan mode withholds every work tool, the model presents a plan or says it cannot act, and the gate turns that into `abstained` and `failure`. Owner: reasoning.
2. **The harness's own handoff synthesis cannot pass its own verifier** (8 runs; already closed by 229896252 on 2026-11-10, before this report, see the correction below). On every `low_delta_guard`, `dispatcher_early_stop` or `max_iterations` handoff, `output-is-model-authored` (`packages/reasoning/src/kernel/capabilities/verify/verifier.ts:388`) rejects the synthesized text by design, so each such stop ships as a failure. Some of these runs had complete evidence (`01M73FTG2J`: 7 artifacts). Owner: reasoning (terminal verify gate).
3. **A paused run writes no terminal event, and the runtime verifier judges the pause** (42 segments). Each pause ends with a `verifier-verdict` from source `runtime` reporting `action-success failed (final-answer returned success=false)`. The instrument now reads the pause correctly. The producer should emit a typed pause (`run-completed` with status `paused`, or a `run-paused` event) and skip the runtime verify. Owner: runtime.
4. **A user stop ships the last raw tool result as the run's output** (`01M7NQA5B6` returned a wiki file instead of the requested summary; `01M7P28FXP`, `01M7P2V72Q`, `01M7R7QJTA` returned raw tool JSON). Entry: `packages/runtime/src/engine/run-interrupt.ts`. Owner: runtime.
5. **No loop guard ended 70 repeated web-search calls** (`01M7TYBXYG`, llama3.2, the same 4 queries cycling until the user stopped the run). This run is now `user-stop`, which is the correct label, but the loop the user reacted to is a loop-detection gap. Owner: reasoning.

## Correction (2026-12-01, later the same day)

**Defect 2 was already closed when this report was written.** Commit 229896252 (2026-11-10 21:23 EST, "honest endings, answer turns, LLM failure recovery, tool-result pairing") deleted the handoff synthesis. The 8 runs above are history, not a live defect. Evidence:

- kernel-warden dated the traces: all 34 run segments with a vetoed handoff synthesis come before the commit. A zero-token rescan of `~/.reactive-agents/traces/` by harness-warden gives the same count, 34 (26 of them `cortex-chat`). The last one is at 2026-11-10 14:44 EST, and none is after the commit. The rescan puts the first one at 2026-11-03 23:49 EST, not 2026-11-07. Only the start of the window differs, and the conclusion stays the same.
- After the commit, only one run fails `output-is-model-authored`: `01M7TDJF9D` (2026-11-19). It has no handoff. It is the tool-artifact case listed in the unattributed table, not the synthesis defect.

**Defect 1 is fixed** in a6f4d7220 ("a plan-posture run is not failed as an abstention"): the give-up gate no longer fails a plan-posture answer as an abstention. The 5 `plan-posture-veto/give-up-gate` labels above stay correct for the runs recorded before the fix.

**The budget-cap relabel still reads correctly as history.** For the 5 pre-fix runs, the iteration cap (or the early stop near it) ended the run. The veto judged the harness's fallback text, not the model's answer, so `environment:budget-cap` names how the run ended. The defect that made those runs ship as failures was defect 2, and it is now closed. One caveat for new traces: `exit_gate` still records `handoff` after the fix (now with `handoffSynthesis: false`), and the deferral in `ruleVerifierReject` (`packages/trace/src/cause.ts`) keys on any `handoff` plus any `deliverable_decision=block`. The rescan finds 2 post-fix runs where it fires: `01M7RW1F72` and `01M7T88PN6` (both 2026-11-19). Both read `budget-cap/cap-cutoff`, but the gate blocked the model's own answer for `output-not-fabricated-measurement`, not a harness synthesis. The deferral should require the block to be on the harness synthesis (`output-is-model-authored` or `handoff-synthesis`). This attribution change is open; it is left for its own cycle, with a before/after reason table.

## Follow-up: the handoff deferral narrowed (2026-12-01)

The caveat above is now fixed. `ruleVerifierReject` (`packages/trace/src/cause.ts`) defers to `ruleBudgetCap` only when the `deliverable_decision` block names harness-authored text: the reason starts with `output-is-model-authored` or `handoff-synthesis`. A block on the model's own answer stays `verifier-reject`, even when an earlier turn in the same segment recorded an `exit_gate` handoff.

Both post-fix runs are multi-turn segments. Earlier turns ended at `max_iterations` with a handoff. A later turn's model answer then failed `output-not-fabricated-measurement` (`01M7RW1F72`: "30 days" and "22.88%"; `01M7T88PN6`: "10%"). The rule paired the handoff from one turn with the block from another.

Method: per-segment `analyzeCause` + `attributeFailure` over both sets, before and after the change, diffed row by row. `rax-diagnose attribute --all` over the Cortex set gives the same verdict totals.

| Set | Segments | Rows changed | `cause` budget-cap | `cause` verifier-reject | `attribute` reasons |
|---|---|---|---|---|---|
| Cortex (`origin: cortex-chat`) | 1,094 | 2 | 30 → 28 | 9 → 11 | unchanged (harness 69, model 55, environment 240, unattributed 16, not-failed 714) |
| Full store (`~/.reactive-agents/traces/`) | 4,628 | 2 | 55 → 53 | 12 → 14 | unchanged (harness 123, model 93, environment 342, unattributed 347, not-failed 3,723) |

The 2 changed rows in each set are `01M7RW1F72` (run 1/2) and `01M7T88PN6`. Both move from `budget-cap/cap-cutoff` to `verifier-reject/tool-evidence-present`. The 5 pre-fix runs where the veto judged the handoff synthesis still read `budget-cap`.

**The attribution reason was already right.** `attributeFailure` scored both runs `model:fabrication-vetoed` before the change, so the verdict and reason tables do not move. The error was in `cause` (how the run ended): it named an iteration cap that had ended an earlier turn. Anyone reading `rax-diagnose cause` for these runs saw an environment cap where the model had fabricated a value.

Note: the full store has grown since the main scan (4,628 segments, not 4,531), so its unattributed count (347) cannot be compared with the 255 above.

Pins: `packages/trace/tests/cause-cortex-unattributed.test.ts`, describe "a fabrication veto on the model's own answer is not hidden behind an earlier handoff". It uses 2 new scrubbed fixtures (`cortex-fabrication-veto-after-handoff-turn.jsonl`, `cortex-fabrication-veto-end-turn.jsonl`), and both were red before the change. A control rewrites the `01M6MQ5PV6` handoff veto to `output-is-model-authored` and checks that it still reads `budget-cap`.

## Instrument changes (packages/trace)

- New cause `paused`, mapped to `not-failed`. Sub-causes added: `user-stop/stop-requested`, `tool-failure/policy-denied`, `plan-posture-veto/give-up-gate`, `success-with-warning/tolerated-partial`. `low_delta_guard` joins the stall stops. `verifier-reject` defers to `budget-cap` when a cap handoff ended the run.
- Run facts and metadata readers moved to `cause-facts.ts`, which brings `cause.ts` from 999 to 929 lines.
- Pins are in `packages/trace/tests/cause-cortex-unattributed.test.ts`, on 8 scrubbed extracts of the real runs (`tests/fixtures/cortex-*.jsonl`). Each rule has a red-on-cut case.
- Docs: the attribution table pin still holds, because `not-failed` is excluded as a non-owner. The `cause` paragraph in `apps/docs/src/content/docs/reference/cli/diagnose.md` does not list `paused` or the new sub-causes yet. That follow-up belongs to docs-warden.
