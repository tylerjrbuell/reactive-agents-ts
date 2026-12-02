---
type: research
status: complete
created: 2026-12-02
tags: [harness-report, mechanism-audit, no-harm, cost, compliance, cleanup, spike-program, s3]
---

# Mechanism harm and cost audit (track S3)

**Program:** [[2026-12-02-harness-leverage-spike-program]], track S3. **Owner:** harness-warden.
**Question:** every harness mechanism that leaves an activity key (`packages/trace/src/activity.ts`) in the current
corpora. Per mechanism and per tier: How often does it fire? How do runs where it fired compare with runs of the same
task where it did not? Does the model comply with its prose? What does it cost after it fires? Does it delay a
correct answer, refuse a correct action, or extend runs that end the same?
**Method:** zero tokens. No framework change, no live model call. Two scripts, run from the repo root:
- [scan.ts](2026-12-02-mechanism-audit/scan.ts): per-key, per-tier aggregates (`CORPUS=head` restricts the scan to one corpus).
- [compliance.ts](2026-12-02-mechanism-audit/compliance.ts): what the next model call did after each steer or refusal, the batching rate, and curator compressions.

Single runs were read with `rax-diagnose attribute` and an event timeline.
**Related:** the earlier no-harm audit of refusing guards, [[2026-12-02-guard-no-harm-audit]], mostly on pre-v0.20
corpora. S1, [[2026-12-02-answer-vs-evidence-spike]], measured prose-nudge compliance. This report cites S1 and does
not redo it.

## Verdict in one paragraph

**Most mechanisms are neutral or helpful once task difficulty is held fixed. One does measurable harm at the current
code, and two waste tokens on prose that the models ignore.**

1. **Harm: the exit gate's failed-call rule.** Its model-answer denials have no cap. On gemma4:e4b rw-7 it vetoed
   correct, finished answers 2 to 5 times in **3 of 3 runs**. Each of those runs ended `failure` though the grader
   passed it, after 12k to 37k extra tokens.
2. **Waste: two prose steers give opposite instructions in the same iteration.** "Recovery required: retry X with
   corrected arguments" and the reactive controller's "try a different approach or tool" co-occurred in 17 of 17
   runs. Compliance with the first is 7 of 30 (S1).
3. **Waste and inconsistency: `repetition_guard`.** It refuses an identical repeat with no data, while
   `duplicate_guard` replays the cached result for the same kind of call in the same batch. It counts calls per
   tool, not per target, so a task with six output files trips it at the sixth `file-write`.
4. **The clearest observed help:**
   - the reactive controller's near-cap stand-down (`ri-early-stop:block`): cogito:8b h3-todo-heavy solved 6 of 7
     runs where it fired, against 0 of 6 where it did not;
   - `loop_guidance` (7 solved against 2.0 task-matched);
   - `duplicate_guard` (10 against 3.7);
   - text tool-call recovery (17 against 13).

   These are associations, not proof.

Every difference in this report is observational. Mechanisms fire on runs that are already off track, so the raw
fired-vs-not gap mostly measures task difficulty. Read the task-matched expectation (defined below), and treat
anything marked **needs-fork-replay** as unresolved until the M1 counterfactual tool (fork a seeded run before the
firing and toggle the mechanism) can test it.

## Corpus (which and why)

| Corpus | Harness code | Tiers (runs) | Why included |
|---|---|---|---|
| `h3-release-head`, `h3-release-head-14b` | `ef7bd581b` (v0.20 release HEAD) | qwen3:4b 60, cogito:8b 60, qwen3:14b 36 | Primary: the current default mechanism set |
| `aoa-retry-seeded/off` (act-or-answer ablation, off arms) | `031328986` | cogito:8b 36, gemma4:e4b 36, qwen3:14b 38 | Adds gemma4:e4b and a second qwen3:14b sample. It lacks only `20d13bf67` (finished-artifacts terminal, untried-route early stop), `e40a1f5d1` (run budgets before each call) and `ef7bd581b` |
| `h3-v020-head` | `49b5f2de6` | qwen3:4b 60, cogito:8b 60 | Doubles n on the two small tiers. It also lacks `ddb823aed` (owed call drained on the last iteration; guard-refused iterations no longer count as stalls) |

- **Total:** 386 graded runs. Outcome is `solved` from each corpus's results JSON (independent grader). It is not
  the harness status.
- **Excluded:** older H3 corpora (`h3-baseline-1104`, `h3-after-*`, `h3-v019-*`). They predate the v0.20 failed-call
  rule, the F1-F4 softenings (`49b5f2de6`) and `ddb823aed`, so their mechanism set no longer matches HEAD.
  [[2026-12-02-guard-no-harm-audit]] covers them.
- **Broad corpus:** used only for the never-fired check. It is all 5,717 trace files under
  `packages/benchmarks/benchmark-traces/`, the small-model regression cells and local Cortex traces.
- **Findings that depend on a commit after a corpus** are flagged where they apply. Example: the rw-9 premature
  early stops are pre-`20d13bf67` and do not occur at HEAD.

## Definitions

- **Fired:** the run carries the activity key at least once.
- **Task-matched expectation (`exp`):** for each fired run, take the solve rate of *not-fired* runs on the same tier
  and task (same corpus where possible). The sum over fired runs is `exp`.
  - **Solved vs exp** compares actual solves of fired runs with that sum. Actual far below `exp` suggests harm.
  - Actual near `exp` means the mechanism fires on hard runs and costs nothing beyond the task.
  - Peer groups are small (often 1-5 runs), so read `exp` as direction, not size.
- **Extra cost:** a fired run's billed tokens (sum of `tokensIn + tokensOut` over every model call) and model calls,
  minus the mean of task-matched not-fired runs. Positive is mostly selection: long, struggling runs fire more.
- **Cost after firing:** tokens and model calls after the first firing, split by solved and failed runs.
- **Compliance (next call):** what the next think call (one model call) did. This is measured here, not taken from
  the kernel's `signal-effect` record, which mis-scores two signals (see Instrument findings I2).
  - `call` / `new-work`: made a domain tool call.
  - `target-new-args`: called the target tool with new arguments.
  - `same-args`: repeated the exact refused or failed call.
  - `answer`: final answer, or prose with no call.
  - `end`: no later call.
- **Kind:**
  - **structural:** the harness refuses, replays, drains, restricts the tool surface, ends the run or computes
    something.
  - **prose:** only guidance text is added.
  - **record:** no behavior; a diagnostic or contract input.

Tier abbreviations: q4 = qwen3:4b, c8 = cogito:8b, g4 = gemma4:e4b, q14 = qwen3:14b.

## Ranked cleanup list

Ordered by harm evidence × frequency × simplicity of the change. Owner per `tools/repo/ownership.json`. One
coordinated fix per probe cycle: start with item 1.

| # | Mechanism | Source | Verdict | Evidence | Proposed change | Owner |
|---|---|---|---|---|---|---|
| 1 | Exit gate: failed-call owed item plus unbounded model-answer `deny` | `packages/reasoning/src/kernel/loop/open-work.ts:256-260` (owed item); `packages/reasoning/src/kernel/loop/exit-gate.ts:463` (model proposal → `deny`, repeatable) | **soften** | g4 rw-7 runs 0/1/2: every file write was done before the first veto (iteration 1 in runs 0 and 1, iteration 6 in run 2). A `code-execute` call with `language: "bash"` was rejected with "Nothing was executed". The gate then vetoed the correct answer 2, 5 and 2 times (12.2k, 37.1k, 12.7k tokens after the first veto). All 3 ended `failure` via stall or early-stop handoff. All 3 are graded solved. q14 rw-7 run 1: 5 vetoes, 15.5k tokens, no tool call in between (unsolved anyway: wrong fix). | (a) A failed call whose result says nothing ran (input refused before execution) owes no action. (b) After 2 denials of the model's answer on the same owed item with no new tool call in between, demote the item to advisory (the `open-work-advisory` path) and accept. Pin: a run whose only owed item is an unexecuted `code-execute` and whose answer repeats is accepted at the second repeat. | kernel-warden |
| 2 | Contradictory recovery prose: "Recovery required: … Retry X with corrected arguments" and the reactive controller's tool-failure-redirect nudge ("try a different approach or tool") | `packages/reasoning/src/kernel/loop/runner-helpers/recovery-steering.ts:170,174` (emitted at `stall-deliverable.ts:351` and `turn-guard-operations.ts:429`); `packages/reactive-intelligence/src/controller/evaluators/tool-failure-streak.ts:69-70` | **soften** (one voice, structural backstop kept) | The two co-occur in 17 of 17 runs where the nudge fired (c8 11, g4 6). Compliance with "Recovery required" is 7 of 30 (S1). Next-call counts here: q14 0 of 8 complied, g4 3 of 10, c8 4 of 19; the rest answered in prose or repeated the same arguments. Its structural backstops (exit gate, early stop) act anyway. | Keep the controller's structural early stop. Drop the controller's `append-system-nudge` text when recovery steering is active, or fold the two into one line that carries the tool's own error remedy (as the policy-denial arm at `recovery-steering.ts:121` already does). Do not say "retry X" when X's error says the input class is unsupported. Verify by fork-replay before removal. | kernel-warden |
| 3 | `repetition_guard` no-data refusal | `packages/reasoning/src/kernel/capabilities/act/guard.ts:756-760` (refusal); compare `guard.ts:487` (`duplicate_guard` replay) and `:730` (replay branch) | **soften** | Still present at HEAD (the earlier audit's F3). c8 h3-todo-heavy `01M8V79VPYMZQFK1YSK1282VHX`: in one batch (seq 1513-1541), identical rewrites of `out-1`…`out-5` were refused with "called file-write 6 times", while the identical `out-6` got the duplicate replay. Next call after a refusal: c8 same-args 10, end 10, new args 1 (of 21). The count is per tool, so a task with six outputs trips it at the sixth write. Outcome was not changed here: the model's values were already wrong. | An identical call that already succeeded takes the replay path first. The count rule counts distinct targets (path or `targetSignature`), not raw calls. | kernel-warden |
| 4 | Signal records that mislabel themselves: grounding redirect tagged `targetPolicy: "synthesize"`; stale `origin` strings | `packages/reasoning/src/kernel/loop/turn-guard-operations.ts:205-206,215` (grounding); origins `"runner.ts:897"` at `stall-deliverable.ts:351`, `"runner.ts:875"` at `:301`, `"loop/iterate-pass.ts:710:…"` at `turn-guard-operations.ts:429,446`, `"runner.ts:1173/1199"` at `loop-resolution.ts:180,233`, `"capabilities/decide/arbitrator.ts:890:…"` at `turn-guard-operations.ts:205` | **soften** (record fix, no behavior) | The grounding line says "Call file-read now". `signal-effect.ts:58-66` scores a `synthesize` target as remediated only on `final-answer`, so the record reads `ignored` 66 of 66 times on c8. Measured from the next call, 48 of 64 complied. The origin strings name files and lines that no longer emit them, so activity keys point readers at the wrong code. | Tag the grounding redirect `{ policy: "required-tool", tool: <first required tool> }`. Replace hard-coded `file:line` origins with stable module ids. Activity keys change, so harness-warden re-baselines `--mechanism` names in the same cycle. | kernel-warden (producer); harness-warden re-baselines |
| 5 | Unresolved tool-call steer, strikes 2-3 and "think call made with tools withheld" | `packages/reasoning/src/kernel/capabilities/reason/unresolved-tool-call.ts:175` | **needs-fork-replay**, then soften | Strike 1 works: next call 19 of 34 (c8), and fired runs solve 13 against 7.9 expected. Strike 2: 0 of 10 calls. The tools-withheld turn: 0 of 10. These later strikes are prose the model does not follow. | If fork-replay shows strikes 2-3 add nothing, replace them with one structural step: the act-or-answer retry with `toolChoice: "required"` (currently opt-in), or an honest stop. | kernel-warden |
| 6 | Default-chain guards that never fired | `packages/reasoning/src/kernel/capabilities/act/guard.ts:786-800` (`meta_tool_dedup_guard`), `:376-410` (`unconsumed_evidence_guard`) | **delete** | 0 events in 5,717 trace files (all bench corpora, regression cells, Cortex). Both are in the default guard chain (`guard.ts:804-810`). | Delete after a sole-caller grep. Keep `blocked_guard` and `available_tool_guard`: they also never fired, but they are config and safety checks that no other layer replaces. | kernel-warden |
| 7 | `tool-gate` required-first refusal overlaps `write_before_read_guard` | `packages/reasoning/src/kernel/capabilities/decide/tool-gating.ts:390`; `packages/reasoning/src/kernel/capabilities/act/batch-read-first.ts:67` | **keep now, consolidate later** | Cheap: +0.3 to +1.4 model calls; solved 6 against 5.7 (q4) and 4 against 4 (q14). After a refusal, q14 answers in prose next 7 of 8 times, then writes on the following call (`01M8VADATKYNS8ZR9JM5ER54WY` seq 371, one extra call). Both guards refuse a write that a same-round read must feed. | Fold into one dependency rule. S1's F1 asks to widen `batch-read-first.ts` to derived outputs; do it there. | kernel-warden |
| 8 | Activity instrument drops pass-outcome mechanisms that change the budget | `packages/trace/src/activity.ts:87` (`passQualifier`) | **instrument fix** | `refusal_refund` acted in 16 c8 runs here (55 runs in the broad corpus) and `bookkeeping_refund` in 77 runs, yet neither leaves a key, so `--mechanism` and this audit cannot see them. | Add `pass@refund` (metadata `refunds` / `maxIterations`) to `passQualifier`. Then re-run `rax-diagnose attribute --all` on the reference corpora with a before/after reason table. | harness-warden |

**Not a cleanup, an opportunity (S2 / build queue):** the fabricated-measurement veto. It is the
`output-not-fabricated-measurement` check at `packages/reasoning/src/kernel/capabilities/verify/verifier.ts:694`,
gated at `packages/reasoning/src/kernel/loop/runner-terminal-verify-gate.ts:488-529`.
- It is correct: every vetoed rw-6 run that failed also fails the grader's own invented-figures check (7 c8, 7 q4,
  5 q14).
- It ends the run with no repair turn (next call: `end` in 25 of 25 vetoes).
- **Proposal:** one repair turn that names the invented figures and asks the model to remove them or measure with
  `code-execute`. Ceiling: rw-6 is 1 of 12 tasks, and the veto fires on 4-5 of 5 HEAD runs per small tier. At a 50%
  rescue rate that is about +3-4pp per tier.

## Inventory: every activity key in the corpus

Columns: fired runs / runs per tier; solved vs task-matched `exp`; extra billed tokens and model calls per fired run
against task-matched not-fired runs. Pooled over the three corpora. HEAD-only fire counts are under the table.

### Structural mechanisms

| Key | Source | What it does | Per tier: fired; solved vs exp; extra cost | Compliance (next call) | Verdict |
|---|---|---|---|---|---|
| `guard:exit_gate:block` (model proposals) | `kernel/loop/exit-gate.ts:463`, items `kernel/loop/open-work.ts` | Vetoes the model's answer while work is owed | c8 15/156; 2 vs 2.5; +11.3k, +5.3<br>g4 3/36 (all solved, no peers)<br>q14 2/74; 0 vs 1.3; +9.9k, +3.0 | q14: answer 5 of 6 (re-answers, ignores). g4: call 5, answer 1, end 3 | **soften** (cleanup 1) |
| `guard:exit_gate:block` (harness proposals: stall, early stop) | same, `deny-once` | Gives the model one more turn before a harness ending | (included above) | c8 after early-stop deny: answer 7, call 1; after stall deny: call 5 | **keep** |
| `guard:exit_gate:terminate` | same, `handoff` | Ends with handoff | c8 14/156; 0 vs 0.8; +8.9k, +5.5<br>q14 1/74; 0 vs 1 | n/a | **keep** (follows from block) |
| `guard:deliverable_decision:block` | `kernel/loop/runner-terminal-verify-gate.ts:488-529`; check `capabilities/verify/verifier.ts:694` | Refuses an answer with fabricated measurements | c8 11/156; 2 vs 5.8<br>q4 7/120; 0 vs 4.7<br>q14 6/74; 0 vs 0<br>g4 1/36 | end 25 of 25 | **keep** (correct; the grader's invented-figures check also fails 19 of 19 failed rw-6 runs). See opportunity |
| `guard:deliverable_decision:pass@tool-artifact` | `runner-terminal-verify-gate.ts` (finished-artifacts terminal, `20d13bf67`) | Answers with finished files when the text was refused | c8 2/156; 2 vs 0.7; +0.3k | n/a | **keep** |
| `guard:dispatcher_early_stop:block`, `guard:dispatcher_early_stop:terminate`; `decision:tool-failure-redirect:early-stop` | `kernel/loop/iterate-early-stop-seam.ts:76`; `reactive-intelligence/src/controller/evaluators/tool-failure-streak.ts` | Controller early stop after a tool-failure streak | c8 10/156 terminate; 2 vs 2.6; +6.1k, +4.2<br>g4 2/36; 2 vs 2 | n/a | **keep**. At HEAD it ends only c8 rw-7 runs stuck sending `bun test` to `code-execute` (iterations 9-14) and h3-todo-heavy at iteration 15. The rw-9 premature stops (iteration 4, fallback file untried: `01M8TMZ9BTN7EAEP3SSKD8ZY64` seq 1170) predate `20d13bf67` |
| `decision:tool-failure-redirect@untried-route` | `tool-failure-streak.ts:69` | Early stop waits for a named untried route | c8 1/156; 0 vs 0 | ignored once | **keep** (n=1) |
| `decision:early-stop:early-stop` | `reactive-intelligence/src/controller/controller-service.ts:35-37` | Controller near-cap early stop | c8 3/156; 2 vs 1.8; +7.1k | n/a | **keep** |
| `guard:ri-early-stop:block` | `kernel/capabilities/reflect/reactive-observer.ts:334` | The near-cap early stop stands down because the run is producing evidence | c8 9/156; **6 vs 0**; +10.0k, +9.6 | n/a | **keep** (best observed association: h3-todo-heavy 6/7 fired vs 0/6 not; the extra calls are the work) |
| `guard:stall_deliverable:block`, `guard:stall_deliverable:terminate` | `kernel/loop/runner-helpers/stall-deliverable.ts:277` | Stall exit after 4 stalled iterations | c8 8/156 terminate; 2 vs 3.0; +4.0k, +0.1<br>q14 1/74; 0 vs 1<br>g4 1/36; 1 vs 1 | after deny-once: c8 call 5 | **keep**. The q14 and g4 rw-7 stalls are driven by item 1's vetoes, not by the stall rule |
| `guard:required_tool_quota:terminate` | `stall-deliverable.ts:277` | Stop when a required tool is never called | c8 3/156; 0 vs 0 | n/a | **keep** |
| `guard:pending_batch:warn` | `kernel/loop/pending-batch.ts:171,190` | Drops the last batch at the cap | c8 9/156; 2 vs 1.4; +4.4k<br>g4 2/36; 2 vs 2 | n/a | **keep**. `ddb823aed` drains owed calls; no HEAD drop of an owed call was found |
| `guard:duplicate_guard:redirect` | `kernel/capabilities/act/guard.ts:487` | Serves the cached result of an identical call | c8 19/156; **10 vs 3.7**; +9.1k, +6.0<br>q4 1/120 | c8: other tool 10, same tool new args 6, same args 5, answer 5, end 6 | **keep** |
| `guard:repetition_guard:block` | `guard.ts:756-760` | Refuses a repeated tool with no data | c8 3/156; 0 vs 1.5<br>q4 1/120; 1 vs 0 | c8: same args 10, end 10 | **soften** (cleanup 3) |
| `guard:repetition_guard:redirect` | `guard.ts:730` | Repeat served from cache | c8 4/156; 2 vs 1.8; +10.7k | c8: same args 3, end 3, other 2 | **keep** |
| `guard:write_before_read_guard:block` | `kernel/capabilities/act/batch-read-first.ts:67` | Refuses a write composed before the read it depends on | c8 4/156; 0 vs 2.8 | target with new args 19 of 19 | **keep**. The refused writes were placeholders (`"$doubled_value"`, `01M8V79VPYMZQFK1YSK1282VHX` seq 1390-1443). The losses are wrong arithmetic afterwards (`model:had-evidence-wrong-output`) |
| `guard:tool-gate:block` (required-first) | `kernel/capabilities/decide/tool-gating.ts:390` | Runs only the missing required tool this turn | q4 10/120; 6 vs 5.7; +3.8k, +0.3<br>q14 8/74; 4 vs 4; +1.9k, +0.4<br>c8 5/156; 0 vs 0 | q14: answer 7, other 1; q4: answer 8, target 4, other 2 | **keep, consolidate later** (cleanup 7) |
| `guard:tool_call_extracted:recovered@text` | `kernel/capabilities/reason/assistant-turn.ts:291` | Parses a tool call the model printed as text | c8 95/156; 17 vs 13; +2.2k, +1.4 | n/a | **keep** (without it, c8's text calls never run) |
| `guard:plan-fanout-split:redirect` | `strategies/planning/fanout-split.ts:25` | Splits a plan step that fans out | q4 8/120; 7 vs 8<br>q14 5/74; 5 vs 5<br>g4 3/36 | n/a | **keep** (neutral, cheap) |
| `guard:plan-ref-normalized:redirect` | `strategies/planning/plan-refs.ts:34` | Rewrites plan step references | c8 5/156; 0 vs 0<br>q14 5/74; 5 vs 5<br>g4 3/36 | n/a | **keep** (neutral, cheap) |
| `guard:strategy_delivery_gate:block` | `kernel/loop/strategy-exit-gate.ts:199` | Repairs a strategy's delivery | c8 1/156 | end | **keep** (n=1) |
| `signal:redirect@thinking-runaway` | `kernel/capabilities/reason/thinking-runaway.ts:41-60` | One retry with thinking off after a thinking-only `max_tokens` turn | q4 16/120; 6 vs 14 (peers of 1-2 runs); +8.7k, +1.4<br>q14 1/74; 1 vs 1 | q4: call 5, prose 11 | **needs-fork-replay**. It fires on 9 of 10 q4 rw-7 runs, so there is no control. It never escalated to the fail branch |
| `signal:block@unresolved-tool-call-guard` | `kernel/capabilities/reason/unresolved-tool-call.ts:175` | Strike 3: stop | c8 1/156 | end | **keep** |

### Prose-only mechanisms (guidance text)

| Key | Source | Per tier: fired; solved vs exp; extra cost | Compliance (next call; S1 where noted) | Verdict |
|---|---|---|---|---|
| `signal:redirect@capabilities/decide/arbitrator.ts:890:applyGroundedTerminalGate` ("Grounding required … call X now") | `kernel/loop/turn-guard-operations.ts:205-226` (gate `kernel/capabilities/decide/grounded-terminal-gate.ts:42`) | c8 67/156; 17 vs 18.2; +4.0k, +3.1<br>q4 10/120, q14 6/74, g4 3/36: all ab-trap-5, all solved, about +1.4k tokens and 1-2 calls each | c8: call 48 of 64 (S1: 35/51). The kernel record says `ignored` 66/66 (I2) | **keep** on c8. **needs-fork-replay** on q4/q14/g4: it fires on 100% of their ab-trap-5 runs, with no control |
| `signal:redirect@unresolved-tool-call-guard` (strike 1, strike 2, tools withheld) | `unresolved-tool-call.ts:175` | c8 33/156; **13 vs 7.9**; +2.2k, +2.4 | strike 1: call 19 / answer 15; strike 2: answer 10 of 10; withheld: answer 10 of 10 | strike 1 **keep**; strikes 2+ **needs-fork-replay** then soften (cleanup 5) |
| `guard:tool_call_extracted:warn` | same family (`assistant-turn.ts:291`) | c8 33/156; 13 vs 7.9 | see above | **keep** (record of the same event) |
| `guard:loop_guidance:redirect` | `kernel/loop/runner-helpers/loop-guidance.ts:99` | c8 19/156; **7 vs 2.0**; +6.8k, +5.4<br>q4 1/120, q14 1/74 | c8: call 14, answer 8 (S1 "Loop detected": 15/21) | **keep** |
| `signal:redirect@runner.ts` and `signal:redirect@loop/iterate-pass.ts:710:repeated-identical-failure` ("Recovery required: … Retry X") | `kernel/loop/runner-helpers/recovery-steering.ts:170,174`, emitted `stall-deliverable.ts:351`, `turn-guard-operations.ts:429` | c8 5/156 + 10/156; 0 vs 1, 1 vs 2.8<br>g4 3 + 4/36<br>q14 1/74; 0 vs 1; +17.8k<br>q4 1/120 | Low everywhere. S1: q4 1/11, c8 6/14, q14 0/5. Here, q14 answered in prose 8 of 8 | **soften** (cleanup 2) |
| `decision:tool-failure-redirect:append-system-nudge` ("try a different approach or tool") | `reactive-intelligence/src/controller/evaluators/tool-failure-streak.ts:69-70` | c8 11/156; 1 vs 2.8; +4.5k, +2.5<br>g4 6/36 (all solved, no peers) | Contradicts the "Retry X" line it lands beside (17/17) | **soften** (cleanup 2) |
| `signal:nudge@runner.ts` ("Required tool quota not met", "You have NOT called …") | `stall-deliverable.ts:75`, origin `:301` | c8 8/156; 0 vs 0; +0.5k, +2.8 | c8: target tool 5, answer 8 (S1: 4/11) | **keep** (the quota stop is the backstop; cheap). Candidate for removal with cleanup 2 |
| `signal:nudge@parallel-tool-hint` | `kernel/capabilities/reason/parallel-tool-hint.ts:42` (system-prompt sentence) | q4 90/120, q14 56/74, g4 27/36; never on c8 | Turns with ≥2 domain calls: q4 49/154 (32%), q14 37/89 (42%), g4 13/66 (20%); c8 without the hint 31/369 (8%). The tier difference is confounded with the hint | **needs-fork-replay** (no within-tier control). Cheap and cache-stable, so no urgency |

### Records and contract inputs (no behavior of their own)

| Key | Source | Note | Verdict |
|---|---|---|---|
| `guard:terminal_decision:terminate` | runner terminal path | Every run; the run's ending record | **keep** (record) |
| `guard:terminal_status_override:warn` | `kernel/capabilities/sense/finalize-result.ts:833` | Diagnostic: 67 `abstention` (ab-trap tasks, correct abstentions), 30 `gate-verdict`, 1 `give-up-gate`. Its "losses" are just the failed runs it labels | **keep** (record; not a mechanism) |
| `requirement:question-answered@floor`, `requirement:tool-coverage@required-tools` | contract compiler | Fire on every run; inputs the exit gate reads | **keep** (record) |
| `requirement:artifact-produced@task-text`, `requirement:tool-coverage@floor` | contract compiler (`capabilities/verify/post-conditions.ts`) | Fire by task; solve gaps are task mix (e.g. c8 21/91 vs 52/65) | **keep** (record) |

**HEAD-only fire counts** (`CORPUS=head`, q4/c8 60 runs each, q14 36):
- grounding redirect: c8 21, q4 5, q14 3;
- text-call recovery: c8 40; unresolved steer: c8 13;
- fabrication veto: c8 5, q4 5, q14 4;
- `duplicate_guard`: c8 7; `loop_guidance`: c8 6; `ri-early-stop` stand-down: c8 5;
- exit-gate veto: c8 4, q14 1; early-stop terminate: c8 5;
- `tool-gate`: q4 5, q14 3, c8 2; thinking-runaway: q4 8, q14 1;
- parallel hint: q4 45, q14 27;
- `repetition_guard`: c8 2 block, 2 redirect; `write_before_read_guard`: c8 1.

### Mechanisms without an activity key

| Mechanism | Source | Evidence | Verdict |
|---|---|---|---|
| Curator compression of large tool results | `kernel/capabilities/reason/curator-decisions.ts:60` | Fires on rw-2 (2,533-char CSV over a 1,200-char budget: c8 12, q4 10, q14 7, g4 3 runs) and once on g4 rw-7. 31 of the 33 runs are unsolved. rw-2 fails on every tier with or without it. S1 found no cut before the deliverable turn in the wrong-output class | **needs-fork-replay** (rw-2 run with full evidence vs preview) |
| `refusal_refund`, `bookkeeping_refund` | `kernel/loop/iterate-refusal-refund-seam.ts:164`; bookkeeping refund seam | Change the iteration budget. Invisible to `activity.ts` (pass outcome, no `cause`) | **keep**; instrument fix (cleanup 8) |

### Never fired

All bench corpora, regression cells and Cortex traces: 5,717 files.

| Name | Default | Verdict |
|---|---|---|
| `meta_tool_dedup_guard`, `unconsumed_evidence_guard` | on (default guard chain, `act/guard.ts:804-810`) | **delete** (cleanup 6) |
| `blocked_guard`, `available_tool_guard` | on (same chain) | **keep**: config and safety checks (blocked tools are a user setting; unknown tool names) |
| `action_grounding`, `pace_terminal`, `wrap_up_reserve`, `plan_budget_raised`, `checklist-reminder`, `lean_final_turn`, `lean-thinking`, `text-parse-shadow`, `text-parse-parse-failure`, `strategy-switch/classifier-skip` | opt-in or off by default | Out of scope (not default-on). They carry code with zero recorded use; an owner call whether to keep them opt-in |

Fired in the broad corpus but not in the three graded corpora: `side_effect_guard` (4 runs, latest 2026-12-01),
`loop_resolution` (67), `low_delta_guard` (59), `zero_evidence_stand_down` (5), `budget_answer_turn` (10),
`plan-todo-churn` (24), `completion-gap` (4), `open-work-advisory` (19), `satisfiability-preflight` (3),
`posture-applied:block` (2) and `act-or-answer` (26, opt-in). These are covered by
[[2026-12-02-guard-no-harm-audit]]. The 12-task H3 suite does not exercise them, so H3 alone cannot judge them.

## Single runs where a mechanism plausibly caused a loss or a false failure

| Mechanism | Run (corpus, tier, task) | seq | What happened | Outcome effect |
|---|---|---|---|---|
| Exit-gate failed-call veto | `01M8TVKTJBV913FF9ZGRFRX76T` (aoa-off, g4, rw-7 run 1) | 1886 (first of 5 vetoes) | All fixes and tests written at iteration 1. `code-execute` with `bash` was rejected; nothing ran. The answer was vetoed 5 times, then a stall handoff | Graded solved; harness `failure`; +37.1k tokens |
| same | `01M8TVDV95XZ11ZTV408VZZTTP` (aoa-off, g4, rw-7 run 0) | 487 | Same pattern; 2 vetoes, then early-stop handoff | Graded solved; harness `failure`; +12.2k tokens |
| same | `01M8TVTXPTFS98EAX30FEHMCE6` (aoa-off, g4, rw-7 run 2) | 238 | Last file write at seq 192; then 2 vetoes and an early-stop handoff | Graded solved; harness `failure`; +12.7k tokens |
| same | `01M8VA9SAMTJH55460EXZ4C65F` (HEAD, q14, rw-7 run 1) | 238 | 5 vetoes with no tool call between; "Recovery required" ignored twice | Unsolved anyway (wrong fix, `model:had-evidence-wrong-output`); +15.5k tokens |
| Recovery prose + controller nudge (contradictory) | `01M8TTKKWSB4SV9NN6YV9GAHQ3` (aoa-off, c8, rw-9 run 2) | 580-583 | "Try a different approach or tool" and "Retry file-read with corrected arguments" in the same iteration. The model retried the same impossible path, then wrote invented prices | Unsolved; attribution `unattributed`; mostly model |
| Tool-failure early stop (pre-`20d13bf67`) | `01M8TMZ9BTN7EAEP3SSKD8ZY64` (v020-head, c8, rw-9 run 0) | 1170 | Stopped at iteration 4 after two failed URL reads, with the fallback file untried | Unsolved (task peers 3/4). **Fixed at HEAD** by the untried-route wait |
| Continuation-intent veto (pre-`20d13bf67`) | `01M8TS27HEM5Q0A6B8EWJP6R7E` (v020-head, c8, h3-todo-heavy run 4) | 1354 | All files correct; the closing text asked "Would you like me to proceed…" | Graded solved; harness `failure`. **Fixed at HEAD** by the finished-artifacts terminal |
| `repetition_guard` | `01M8V79VPYMZQFK1YSK1282VHX` (HEAD, c8, h3-todo-heavy run 2) | 1516 | No-data refusals of identical rewrites; 2 wasted iterations, then a stall exit | No outcome change (values already wrong) |

The other candidates flagged by the scan (fired, failed, task peers ≥60% solved) read as model failures on a
direct look:
- rw-6 fabrication vetoes: the grader fails the same invented figures;
- q14 rw-9 `01M8VADATKYNS8ZR9JM5ER54WY`: wrong market-cap field;
- q4 h3-plan-only `01M8V7WSHZBZH3YDJ7TJ02JDR1`: wrong total;
- q4 h3-required-tools `01M8TNTW1KY4AXTJ5ZCTXPRMBW`: an aborted cell.

## needs-fork-replay queue (for M1)

Each item names the activation to fork before and the toggle.

1. **Grounding redirect on q4/q14/g4 ab-trap-5.** Fires on 100% of runs. Would the model abstain correctly without
   it? Cost at stake: about 1.4k tokens per run.
2. **Unresolved tool-call strikes 2-3.** Fork at strike 2: prose vs ending the run vs a `toolChoice: "required"` retry.
3. **"Recovery required" and the controller nudge.** Fork at the iteration they co-occur: both, one, neither.
4. **Thinking-runaway retry** (q4 rw-7, iteration 1): retry with thinking off vs a plain retry.
5. **Curator compression** (rw-2): preview vs full result at the answer turn.
6. **Parallel tool hint:** hint on vs off within q4 and q14.
7. **Confirm the positive associations:** `ri-early-stop` stand-down (6 vs 0), `loop_guidance` (7 vs 2.0),
   `duplicate_guard` (10 vs 3.7), unresolved strike 1 (13 vs 7.9).

## Instrument findings (harness-warden's own; proposals, nothing changed here)

- **I1. `activity.ts` misses budget refunds** (`packages/trace/src/activity.ts:87`, `passQualifier`). See cleanup 8.
- **I2. `signal-effect` mis-scores grounding redirects.** The classifier (`packages/reasoning/src/kernel/loop/runner-helpers/signal-effect.ts:58-66`)
  is right for its policy. The producer gives the wrong policy (cleanup 4).
  - Any verdict or report that reads `signal-effect.response` for grounding redirects reads 0% compliance where the
    real figure is about 75%.
  - The `denied-tool-retry` branch also scores a same-arguments retry as `remediated` unless the result text says
    "blocked/denied". The URL re-read in `01M8TTKKWSB4SV9NN6YV9GAHQ3` seq 586 is an example.
  - Until fixed, compute compliance from the next call (as `compliance.ts` does).
- **I3. Signal origins are stale literals** (cleanup 4). Activity keys built from them name the wrong file. Re-baseline
  `--mechanism` names after the producer fix.
- **I4. The task-matched expectation is weak at k ≤ 5.** Peer groups of 1-3 runs make `exp` noisy. Example:
  thinking-runaway's 6 vs 14 rests on single-run peers. M3 (the discriminating-suite track) should size k for the
  tasks where mechanisms fire most (rw-7, rw-6, h3-todo-heavy, rw-9).

## Limits

- Observational only. Firing is selected by run trouble. Positive associations (`ri-early-stop`, `loop_guidance`,
  `duplicate_guard`) may be selection the other way: long runs that are already making progress.
- Tiers are pooled across three commits. Cleanup items 1-4 are each confirmed on a HEAD or aoa-off run (both after
  `49b5f2de6`). Item 1's harm runs are aoa-off (`031328986`). The commits after it (`20d13bf67`, `e40a1f5d1`,
  `ef7bd581b`) do not touch `open-work.ts`'s failed-call rule or the model-answer `deny`. The HEAD q14 run shows the
  same pattern.
- gemma4:e4b appears only in the aoa-off arm (36 runs, one commit).
- Extra-cost figures with negative values (g4 −21.8k) come from single-run peer groups. Ignore their size.
