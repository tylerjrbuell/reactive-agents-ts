---
type: research
status: complete
created: 2026-12-02
tags: [harness-report, no-harm, guards, exit-gate, refusal, small-models, capable-tiers, cogito, qwen3, gemma4]
---

# No-harm audit of every refusing kernel guard

**Owner:** harness-warden. **Question:** the owner rule (2026-12-02) says the harness never holds an agent back. It only
boosts and complements, deterministically, by failure class and model tier. Which kernel guards and gates refuse,
reject, veto or redirect a model action? For each one: how often does it fire, what does the model do on the next
iteration, and does the firing go with a lost run because the guard caused it or because the run was already lost?
**Method:** zero tokens. Trace scans with `bun` plus `rax:diagnose attribute`. No live model call. Script:
[scan.ts](2026-12-02-guard-no-harm-audit/scan.ts). Run it from the repo root. It prints the aggregates every table below is
built from. Prior spike on one guard: [[2026-12-02-small-model-lever-spikes]] (S1).

## Verdict in one paragraph

Most refusing guards are neutral or helpful once task difficulty is controlled for. They fire in runs that are
already off track. Four mechanisms hold a model back. For each there is trace evidence that it refused a correct answer, a needed call,
or data the run already had:

1. **The exit gate's failed-call rule** (`packages/reasoning/src/kernel/loop/open-work.ts:233`, added 2026-12-01, in the
   v0.20 release candidate). It vetoes a correct answer when an action tool failed once, even if the task was then
   done another way.
2. **`side_effect_guard`** (`packages/reasoning/src/kernel/capabilities/act/guard.ts:555-580`). It refuses every second
   call to any tool whose *name* contains `create`, `update`, `send` and similar words, whatever the arguments.
3. **`repetition_guard`** (`guard.ts:652-730`). It refuses an identical re-read with no data, where `duplicate_guard`
   would have served the cached result.
4. **Paths quoted inside an attached file became owed writes** at the exit gate. There are 3 runs (2026-11-17) and no
   later test.

Calls: **soften** 3 of these, **measure** 1, plus 5 others with too little data. **Keep** the rest. No guard has a
measured *benefit* large enough to call proven. The positive ones are `unresolved-tool-call` strike 1 (cogito +6
passes over the task-matched expectation) and `dispatcher_early_stop` on qwen3:4b (+4).

## Corpora

| Corpus | Runs | Outcome used |
|---|---|---|
| `packages/benchmarks/benchmark-traces/` loose files + `h3*` (incl. `h3-v019-*`, `h3-baseline-1104`, `h3-after-*`) | cogito:8b 261, qwen3:4b 230 | `eval-graded.passed` (independent grader) |
| `h3-v020-rc` (v0.20 release candidate, round 1) | 75 at audit time (the directory was still growing) | `eval-graded.passed` |
| `2026-12-02-small-model-regression` traces | 123 (gemma4:e4b, qwen3.5, gemini-3.5-flash) | harness status (`run-completed`) |
| Cortex `~/.reactive-agents/traces` | about 1,640 non-fixture runs, 58 models | harness status |

**Tier groups:**
- **H3 graded** is cogito:8b and qwen3:4b. These are the only clean outcomes.
- **Local [status]** is the small local models in Cortex and the regression cells: mimo-v2.6, gemma4:e4b, qwen3.5,
  llama3.x, nemotron and others.
- **Capable [status]** is the no-harm view. It covers local models of 14b and up (cogito:14b, qwen3:14b,
  bonsai-2:27b) and the cloud models (gemini-2.5/3.x flash, gpt-4o, gpt-4.1(-mini), claude-haiku/sonnet, grok-4,
  qwen3.8-27b and gpt-oss-120b).

**Caveat on [status] corpora.** A guard that terminates a run, or an exit-gate veto that stands, *sets* the run's
status. So the [status] pass rate of affected runs is partly the guard's own verdict, not an independent outcome. For
terminating guards and exit-gate vetoes, only the H3-graded rows count as outcome evidence. The [status] rows count as
behavior evidence only (what the model did next).

## Definitions

- **Fires / runs:** guard events, and the runs with at least one event. Older traces carry the duplicate-guard tag and
  the gather-dedup note only as message text. For those, one firing is put at the first iteration whose messages carry
  the text.
- **Next iteration:** the next think call (one model call) of the same run after the event.
  - `repeat` means the model re-issued the refused call (same name and canonical arguments) after a call refusal. After
    an answer veto, it means the model answered again with no new work.
  - `new-work` means a domain tool call other than the refused one.
  - `answer` means `final-answer` or prose with no domain call. This *complies* when the gate asked only for the final
    answer.
  - `empty` means no call and no text. `end` means the run had no later iteration.
- **Affected vs unaffected:** pass rate of runs where the guard fired vs runs of the same model where it did not.
- **Task-matched (selection check):** for each affected run, the expected pass is the pass rate of *unaffected* runs on
  the same model and task. The table gives actual passes against the sum of those expectations. If actual is close to
  expected, the guard costs nothing beyond the task's difficulty. If the affected rate sits far below the unaffected
  rate but close to the task-matched expectation, the guard fires in hard or already-lost runs (selection). It is not
  the cause.

## Per-guard table

Activity keys follow `guard:<name>:<outcome>` or `signal:<kind>@<origin>`. Fires/runs are pooled over every corpus.
The *capable* column is the capable [status] subset. Graded cells read `pass/runs affected vs pass/runs unaffected`.

### Call refusals (a model's tool call is not run)

| Guard (anchor) | Fires / runs | Capable | Next iteration (pooled) | H3 graded: affected vs unaffected | Task-matched actual / expected | Call |
|---|---|---|---|---|---|---|
| `duplicate_guard:redirect` (`act/guard.ts:448`, emit `:548`): serves the cached result plus the `Already done` note | 224 / 113 | 57 / 21 | repeat 83 (60 from llama3.2 in 3 runs), new-work 76, answer 34, empty 31 | cogito 10/37 vs 80/195 | 39 / 45.6 (cogito 10 / 11.0; capable 11 / 9.0) | **keep**. It already serves from cache. No capable-tier cost |
| `repetition_guard:block` (`act/guard.ts:652-730`): no-data refusal | 16 / 9 | 6 / 2 | repeat 5, empty 5, answer 4, new-work 2 | cogito 0/2, qwen3 0/1 | 3 / 4.6 | **soften**: identical re-call goes to the cache replay; see F3 |
| `side_effect_guard:block` (`act/guard.ts:555-580`) | 5 / 4 | 0 | answer 3, new-work 2 | none | 1 / 1.6 | **soften**: see F2 |
| `tool-gate:block` `required-first` (`decide/tool-gating.ts:390`) | 11 / 10 | 0 | repeat 5, answer 4, new-work 2 | cogito 0/5 (task-matched 0), qwen3 1/2 | 1 / 1.7 | **keep**. It stopped blind writes before the read (qwen3 RC `01M8TG7Z35N9`) |
| `tool-gate:block` `empty-args` (`decide/empty-args-batch.ts:60`) | 38 / 13 | 0 | repeat 31 | none | 9 / 8.2 | **keep**. The call would have failed schema anyway |
| `plan-todo-churn:block` (`policy/plan-todo-churn.ts:180`) | 495 / 24 | 0 | repeat 450 | none | 13 / 18.6 | **keep (fixed)**. 417 of the fires are the pre-fix todo-cap deadlock (C9, fixed `592310aee`). The residual is C12 in [[2026-12-02-small-model-regression]] |
| `posture-applied:block` (`policy/run-posture.ts:218`) | 5 / 2 | 2 / 1 | repeat 3 | none | 0 / 1.0 | **keep**. Plan mode is the user's choice |
| `signal:redirect@unresolved-tool-call-guard`, "tool call on a tools-withheld turn refused" (`reason/unresolved-tool-call.ts:175`) | 24 / 23 | 1 / 1 | **end 22** | cogito 0/1 | 0 / 11.5 | **measure**. It fires only on the exit gate's answer turn after 4 stalled iterations (selection). The outcome is status-circular, and the refused call also becomes owed work (`open-work.ts:225`) |
| `act-or-answer` (`reason/act-or-answer.ts:436-569`) | 0 | 0 | none | none | none | **measure**. Default off. Needs the L1 ablation from the lever spike |

### Answer vetoes (a model's final answer is refused)

| Guard (anchor) | Fires / runs | Capable | Next iteration (pooled) | H3 graded | Task-matched | Call |
|---|---|---|---|---|---|---|
| `exit_gate:block`, `proposedBy: model` (`loop/exit-gate.ts:618-700`; owed items from `loop/open-work.ts`) | 144 / 67 | 39 / 16 | new-work 51, empty 41, repeat 31, end 18 | cogito 1/2, qwen3 1/1 (RC) | 24 / 36.6 (status-circular) | **soften the failed-call rule** (F1). The rest is **keep**: most vetoes are correct (see below) |
| `signal:redirect` "Grounding required" (`decide/grounded-terminal-gate.ts` via `arbitrator.ts:197`; text `runner-helpers/grounded-terminal.ts:113`) | 171 / 165 | 0 | repeat (prose again) 103, new-work 68 | cogito 44/153 vs 46/79 | 44 / 62.0 | **keep** (selection; see note) |
| `strategy_delivery_gate:block` (`loop/strategy-exit-gate.ts:199`) | 1 / 1 | 0 | none | none | none | **measure** (n = 1) |
| `completion-gap:warn`, `open-work-advisory:warn` (`verify/completion-gap.ts:54`, `loop/open-work.ts:131`) | 25 / 23 | 4 / 4 | none (advisory, nothing refused) | none | 20 / 16.0 | **keep**. These are the 2026-12-01 softenings of two former refusals |

**Grounding-required note.** Almost every cogito run's first firing is at iteration 1, right after a turn-0 "here's the plan" reply
with no tool call. Those are the L1 stalls in the lever spike. Per task, affected runs trail unaffected runs on the same
task. Examples: rw-9 6/13 vs 10/10, h3-exact-value 13/22 vs 10/10. But ab-trap-5 runs 16/16 vs 5/7. Without the gate,
the no-call reply would end the run as a plan text. Every one of the 44 affected passes made a tool call after the
redirect. The 18-pass gap to the task-matched expectation is the stall's, not the gate's. The 60% "prose again" rate is
the cogito extraction gap: fenced pseudo-calls such as ```` ```bash file-read <path>``` ````. It is not an argument to
drop the gate.

**Exit-gate vetoes of the model's answer, read one by one (67 runs).** The correct vetoes are the majority:
- Prose claims of a write that never ran. Examples: "I've updated the Notion page" (gemini-2.5-flash `01M8SV10N4AG`,
  7 vetoes), and "Here are the files that were written" with zero calls (cogito `01M75ZAEXZZS`, then an honest
  abstention).
- 24 runs where `notion-create-pages` / `notion-update-page` failed and never succeeded.

The false vetoes are F1 (8 runs) and F4 (3 runs). Two older false vetoes are already fixed: C2, the plan refused for
a withheld write (now `open-work-advisory`), and C9.

### Harness-exit vetoes and answer turns (the gate denies a *harness* exit once and gives the model a turn)

These run opposite to holding back: they hand the model one more iteration before a harness-written ending.

| Guard (anchor) | Fires / runs | Capable | Next iteration | H3 graded | Task-matched | Call |
|---|---|---|---|---|---|---|
| `exit_gate:block` for `stall_deliverable` / `loop_resolution` / `dispatcher_early_stop` / `low_delta_guard` / `max_iterations` proposals | 196 / 193 | 31 / 31 | answer 91, new-work 67, empty 30 | cogito (stall) 6/15 vs 84/217 | 57 / 79.7 pooled; cogito (stall) 6 / 4.9 | **keep** |
| `signal:redirect@exit-gate-answer-turn` (tools withheld) (`reason/answer-turn.ts:58`) | 95 / 94 | 10 / 10 | answer 70, new-work 22 | cogito 4/8 vs 86/224 | 34 / 32.3; capable 8/10 [status] | **keep** |
| `budget_answer_turn:block` (`loop/budget-answer-turn.ts:130`) | 10 / 10 | 3 / 3 | answer 8 | none | 5 / 2.5 | **keep** |

### Steers (text redirect, nothing refused)

| Guard (anchor) | Fires / runs | Capable | Next iteration | H3 graded | Task-matched | Call |
|---|---|---|---|---|---|---|
| `signal:redirect@unresolved-tool-call-guard`, shaped-reply strike (`reason/unresolved-tool-call.ts:175`) | 105 / 82 | 7 / 6 | answer 52, new-work 43 | cogito 16/45 vs 74/187 | 18 / 26.0; **cogito 16 / 10.0** | **keep** (best measured benefit) |
| same, "think with tools withheld" | 14 / 9 | 0 | answer 14 | cogito 0/6 | 2 / 0.3 | **keep** |
| `loop_guidance:redirect` `repeated-tool-call` (`runner-helpers/loop-guidance.ts:96`) | 35 / 31 | 0 | new-work 24, answer 8 | cogito 3/11 vs 87/221 | 15 / 14.2 | **keep** |
| `loop_guidance` `no-new-evidence` | 36 / 22 | 24 / 11 | new-work 25 | none | 8 / 10.0 | **keep** |
| `loop_guidance` `consecutive-thoughts` / `repeated-thought` | 21 / 17 | 7 / 4 | answer 9, new-work 7 | cogito 1/8 | 3 / 4.4 | **keep** |
| `loop_guidance` `evidence-staleness` | 14 / 9 | 1 / 1 | **empty 8** | none | 1 / 6.2 | **measure**. The empties are gemma4:e4b's (6 of 8) |
| gather-dedup note (`assembly/gather-dedup.ts:172`) | 77 / 77 | 16 / 16 | new-work 39, answer 21, empty 17 | cogito 7/20, qwen3 3/16 | 23 / 24.8 | **keep** (neutral) |
| `Recovery required` (`runner-helpers/recovery-steering.ts:113-140`) | 252 / 172 | 23 / 17 | new-work 176, answer 41, empty 34 | cogito 7/24 vs 83/208, qwen3 24/25 | 48 / 76.8 | **measure**. It fires only after tool failures (strong selection). It also has a mislabel: see F1 |
| `signal:redirect@thinking-runaway` (`reason/thinking-runaway.ts:47`) | 40 / 40 | 0 | new-work 17, answer 17 | qwen3 10/13 vs 143/194 | 15 / 14.5 | **keep** |
| required-tool nudge (`runner.ts`, "Required tool quota not met") | 14 / 9 | 0 | empty 6, new-work 5 | cogito 0/6 (task-matched 0), qwen3 2/2 | 2 / 2.0 | **keep** |

### Terminations (the run is ended)

| Guard (anchor) | Fires / runs | Capable | Still progressing at stop* | H3 graded | Task-matched | Call |
|---|---|---|---|---|---|---|
| `dispatcher_early_stop:terminate` (`loop/iterate-early-stop-seam.ts:76`) | 135 / 133 | 44 / 42 | 81 stops; capable 30, incl. 15 of 16 capable-local stops | **qwen3 13/15 vs 140/192**, cogito 7/22 vs 83/210 | qwen3 13 / 8.8; cogito 7 / 8.6 | **keep** on graded evidence; **measure** on capable tiers |
| `loop_resolution:terminate` (`runner-helpers/loop-resolution.ts:143`) | 68 / 66 | 9 / 9 | 9 | qwen3 3/14, cogito 0/4 | qwen3 3 / 2.1; cogito 0 / 0.5 | **keep** |
| `stall_deliverable:terminate` (`runner-helpers/stall-deliverable.ts:277,429`) | 68 / 65 | 11 / 11 | 31 | cogito 2/10, qwen3 0/3 | cogito 2 / 3.4; qwen3 0 / 0 | **keep** |
| `required_tool_quota:terminate` (same file `:277`) | 4 / 4 | 0 | 0 | cogito 0/3 | 0 / 0 | **keep** (cogito never passes h3-required-tools) |
| `zero_evidence_stand_down:terminate` (`loop/iterate-assessment-seam.ts:287`) | 5 / 5 | 0 | 0 | none | 0 / 2.3 | **keep** (read: honest abstention after a fabricated "written" claim); n is small |
| `low_delta_guard:terminate` (`runner-helpers/tier-guards.ts:73`) | 5 / 5 | 1 / 1 | 2 | none | 0 / 0 | **measure** (n = 5, all pre-v0.19, ungraded) |
| `satisfiability-preflight:terminate` (`loop/runner.ts:591`) | 3 / 3 | 0 | none (no model iteration) | none | none | **keep** (impossible-task abstention before any spend) |

\* *Still progressing:* the last two think iterations before the stop made a domain call not seen earlier in the run.
This is a crude proxy, so read it as "could have been cut short", not as harm.

`exit_gate:terminate<max_iterations>` (96 / 70) is the iteration budget running out. It is not a guard veto. One
aside: 39 of the 47 capable cloud stops at the cap came while the model was still making new calls, and 32 of those
ended failed. That points to the run budget on capable tiers, not to any guard. It is worth a look by whoever owns
budget defaults.

## False rejects: the guards that held a model back

**F1. Failed-call rule at the exit gate** (`packages/reasoning/src/kernel/loop/open-work.ts:229-234`, from 2026-12-01).
It owes "the `X` call failed and no later `X` call succeeded, so its action is not done" for any action tool that
failed once in a task that asks for a change. It does not check whether the change landed through another call, or
through a sibling call to the same tool in the same batch.
- 32 runs carry the item. 24 are correct (Notion create/update failed and never succeeded).
- 8 are false: code-execute ×4, shell-execute ×2, `notion-search-agents` ×2 (a search tool counted as an action).
- `01M8TFTE84MG` (qwen3:4b, RC, `h3-required-tools`):
  - code-execute failed. The model read the CSV, wrote `mean.txt` = 21.83 (correct) and answered at iteration 3.
  - The gate vetoed the correct answer 5 times. `Recovery required: code-execute was refused by tool policy … Do not
    finalize yet` was added; the error is a `FileNotFoundError`, not a policy denial.
  - The model ran a no-op code-execute at iteration 8 to clear the gate and passed at iteration 10. The budget was 10
    iterations: one more and a solved task fails.
- `01M8SP0TX5QK` (mimo-v2.6, Cortex):
  - "send me my disk usage." `df -h` succeeded, and a sibling `du` on protected directories failed in the same batch.
  - The correct answer was vetoed twice. `repetition_guard` then refused further shell calls.
  - The run ended `failure` with the right answer in hand.
- `01M8TG3TMANJ`, `01M8THBS3667` (cogito, RC): the gate fired, but cogito's mean was wrong anyway (attribution
  `model:had-evidence-wrong-output`). No cost there.
- **Call: soften.**
  - A failed action call is cleared when the task's requested change has landed (the artifact or side effect the
    requirement names), or when a same-tool call in the same batch succeeded.
  - A failed call to a tool that cannot make the requested change (search, compute, shell probe) becomes advisory,
    like the plan-posture advisory beside it at `open-work.ts:208`.
  - Fix the policy-denial match in `recovery-steering.ts:79-80` (it matched a plain runtime error).
  - Owner: kernel-warden.

**F2. `side_effect_guard`** (`packages/reasoning/src/kernel/capabilities/act/guard.ts:245-250,555-580`).
- After one success, it refuses *every* later call to a tool whose name contains `send/create/delete/push/merge/fork/update/assign/remove`.
- The message says "with different parameters". Identical re-sends are already caught by `duplicate_guard`, so this
  guard only ever blocks *distinct* calls.
- 4 runs, all mimo-v2.6:
  - `01M8T7MHKAE9`: a probe `notion-create-pages` succeeded, then the real report page was refused twice. The run
    "succeeded" with a chat summary and no report page.
  - `01M8QV2GWRTQ`: a rename `notion-update-page` with a corrected `page_id` was refused. The run failed.
- Any task that asks for N pages, N messages or N tickets hits this.
- **Call: soften.**
  - Refuse only a second call on the *same target* (`targetSignature`, as the repetition guard's superseded-write
    carve-out already does).
  - Let distinct targets through.
  - The name-substring heuristic is the same kind of model-agnostic but name-coupled rule as the healing gate. Prefer
    tool-declared side-effect metadata where it exists.
  - Owner: kernel-warden.
- n is small. The logic, not the count, is the evidence.

**F3. `repetition_guard` no-data refusal of an identical repeat** (`guard.ts:652-730`).
- `01M8TG3D0B1DD7` (cogito, RC, h3-todo-heavy). At iteration 4, an identical re-read of `notes-2.txt` got the cached
  replay (`duplicate_guard`).
- After that replay, which listed the outstanding work, the model moved on in one iteration.
- At iteration 10, an identical re-read of `notes-4.txt` got "You have already called file-read 5 times. Stop
  repeating" with no data. The model sent the same call again at iteration 11 and was refused again.
- The run hit `max_iterations` (budget 15) with out-5 and out-6 unwritten.
- Capable tiers: gemini-flash-latest answered all 4 of its refusals with an empty reply (1 run, which passed).
- **Call: soften.**
  - An identical call that already succeeded should take the duplicate-guard replay path (cached result plus
    outstanding list) before the count rule applies.
  - Check why the duplicate guard did not claim the iteration-10 call. Guard order or the "followed by a successful
    observation" scan are the likely candidates; this is not verified.
  - Owner: kernel-warden.

**F4. Quoted paths in an attached file became owed writes** (exit gate, 2026-11-17).
- gemini-2.5-flash, "Summarize the recent memories here [File: .agents/MEMORY.md]" (`01M7NKCZ7Y38`, `01M7NN0PF9ES`,
  `01M7NQA5B63R`).
- Correct summaries were vetoed 2 to 6 times with outstanding "write the file ./runner.ts, ./react-kernel.ts, …". These
  are paths *mentioned in the pasted file*. All 3 runs ended `failure`.
- No attachment run exists after 2026-11-17, and no commit since names a fix.
- **Call: measure.**
  - Run a zero-token unit check: the requirement compiler (`artifactProduced` from task text, see
    `verify/post-conditions.ts:60,599`) gets a task whose `[File: …]` block quotes paths.
  - Assert no `artifact-produced` requirement comes from inside the block.
  - Owner: kernel-warden.

## Capable tiers (the no-harm view)

- **No cost measured:** `duplicate_guard` (capable task-matched 11 / 9.0), the answer turn (8/10), `budget_answer_turn`
  (3/3) and the exit gate's harness-exit vetoes.
- **Held back:**
  - F4 (gemini-2.5-flash, 3 runs).
  - `repetition_guard` empties (gemini-flash-latest).
  - Exit-gate model vetoes on gemini-3.1-flash-lite (8 in one run). These were C2: plan posture refusing a withheld
    write, fixed 2026-12-01.
- **Unknown:** `dispatcher_early_stop` stopped capable-local runs while they were still making new calls (15 of 15
  bonsai-2:27b / cogito:14b / qwen3:14b runs). Several capable runs were stopped at iteration 2 of a 4-iteration
  budget. All of them predate v0.19 and none is graded. A capable-tier H3 slice (qwen3:14b or a cloud model, k ≥ 3)
  would settle it.

## What postdates the v0.19 traces

These guards have no or little v0.19 evidence. They need the RC traces (`h3-v020-rc`, round 2 when done) to judge:
- the failed-call rule (F1);
- `completion-gap` and `open-work-advisory` (both 2026-12-01);
- the `plan-todo-churn` cap fix (`592310aee`);
- the repetition guard's run-budget backstop (2026-11-19);
- the duplicate guard's pairing hint (2026-11-19).

RC round 1, snapshot of 75 runs:
- grounding-required: 16 cogito runs (6 pass);
- shaped-reply strike: 8 (2 pass);
- `duplicate_guard`: 3 (1 pass);
- `repetition_guard`: 3 (0 pass);
- exit-gate model vetoes: 2 runs, one of them F1.

`rax:diagnose attribute --all h3-v020-rc` gives 36 failed runs: 30 model, 2 harness (1 `harness:false-veto`, 1
`harness:tool-call-dropped`), 1 environment, 3 unattributed.

## Instrument notes (harness-warden's own)

- **Passed runs hide a false veto.** `rax-diagnose attribute` explains failures only. F1's qwen3 run passed and reads
  as `not-failed`, though it spent 6 of 10 iterations under a wrong veto. A "cost on passed runs" view in
  `packages/diagnose` would surface it: iterations spent under a veto or refusal that the run later cleared without
  doing the owed work. This is harness-warden's own instrument and can be done without dispatch.
- **Status is circular** for ungraded corpora (see Caveat). Every guard whose call rests on [status] data is marked
  measure, or keep on behavior only.
- **Definition drift from the lever spike.** That spike counted 19 of 39 cogito "repeats" after the duplicate tag
  (any identical read in the next iteration). This audit counts 13 of 42, matching the refused call's arguments
  against the next iteration only.
- **The RC directory grew during the audit** (57, then 75 traces). The RC numbers are a snapshot.

## Dispatch (needs approval)

One coordinated fix per probe cycle. Suggested order:
1. **F1** (kernel-warden): failed-call owed work honors a landed change and same-batch success. Non-change tools go
   advisory. Fix the policy-denial match. Verify with an H3 rerun of `h3-required-tools`, `rw-6` and `rw-7` on
   qwen3:4b and cogito:8b, k = 5, before and after.
2. **F2 + F3** (kernel-warden, both in `act/guard.ts`): distinct-target side-effect calls pass, and an identical
   succeeded call is replayed, not refused. Verify with `h3-todo-heavy` plus a multi-create scripted cell.
3. **F4** (kernel-warden): zero-token unit check first.

The **measure** items need a capable-tier H3 slice and the L1 act-or-answer ablation. They do not need new code.

## Frontier MCP runs: did the harness hold gemini-3.5-flash back?

**Question.** Round-2 live results (`2026-12-02-small-model-regression/results-fix2/summary.txt`) show the capable
cloud tier at 1/3 on `mcp-discover` and 2/3 on `mcp-auto`. On the same `mcp-discover` task, gemma4:e4b scored 4/5. All
six traces were read with zero tokens: `rax:diagnose cause`, `attribute` and `grep` on
`results-fix2/traces/fix2-frontier__mcp-{discover,auto}__*` (gitignored, local only). Task: crypto prices plus
per-coin trends, then a Notion page. Budget: `maxIterations` 16, raised to 18 by two todo-only refunds (the cap of 2
per pass for a list the model wrote itself). Tools: `crypto-price`, `web-search`, `notion/notion-create-pages`, plus meta
tools. Probe fixture: `crypto-price` returns `price: null` for coin names and real prices only for tickers.
`web-search` returns a per-coin canned page keyed on the coin named in the query. A broad query gets the bitcoin
page.

**Per failed run** (iterations are LLM calls used of the cap; "write visible" reads `tool-surface-resolved` and the
wire `toolSchemaNames`):

- **mcp-discover `01M8TDTKS28EDQHGW29RZZZ63N`: harness.** 18 of 18 calls. The write was visible from iteration 0
  (`owed-tool-pinned` every iteration, compact schema). Two `discover-tools` calls (iterations 2 and 3) disclosed
  `crypto-price` and `web-search`. Six todo-only iterations (0, 1, 4, 5, 14, 15), two refunded. Eight work calls
  (6-13): the first `crypto-price` used coin names and got null prices; three broad searches returned the same bitcoin
  page; per-coin searches and a ticker `crypto-price` followed. Iteration 16 made the write. It failed validation: the
  model sent `properties.title` in Notion API shape, and the compact schema shows only `properties: object`.
  Iteration 17, the last think the cap allowed, sent the corrected call (`title` as a string, the shape that
  succeeded in the passing runs). The pending-batch rule **dropped** it (`pending_batch` warn, `cause:
  run-budget-exhausted`), and the run failed at `max_iterations`. No refusing guard fired. `ri-early-stop` stood
  down.
- **mcp-discover `01M8TDVCW2B2154WGV514P283D`: model (budget contributes).** 18 of 18 calls. The write was visible
  from iteration 0. Seven todo-only iterations (0, 1, 3, 4, 13, 14, 16), two refunded. Two `discover-tools` calls:
  one useful (iteration 2), and one at iteration 15 looking for a Notion lookup tool that does not exist. Eight work
  calls (5-12), one per iteration, never batched. The model never called the write. At iteration 16 it marked its own
  "find Notion workspace" row done. Its iteration-17 `todo` call was dropped at the cap. No refusing guard fired.
- **mcp-auto `01M8TDZ0EZ5GWDAGN663K1BEPE`: harness.** 10 of 18 calls, so 8 iterations were left. Every allowed tool
  was visible at iteration 0 (`allowed-floor`); there was no discovery step. Iterations 3-6 were broad searches;
  iterations 4-6 returned the bitcoin page again. At iterations 7 and 8 the model sent new, per-coin queries
  ("Ethereum ETH market price trends…", "XRP XLM price trend…"). `repetition_guard` refused both with "its last 2
  results added no new information". In the fixture those queries return new pages, as run `01M8TDTKS…` shows (an
  Ethereum query there got the ETH page). The stall counter took the two refused iterations as model stalls. It hit
  4/4 at iteration 9, and the exit gate gave `deny-once`. The model's one turn was `todo` done (meta-only, which holds
  the count). The stall then re-proposed, and the gate ended the run as a `handoff`, failed. The owed write was never
  tried.

The passing runs did the same work in 11-13 iterations. They put `todo` calls in the same batch as real calls, or
skipped the start/done marks. In 3 of 4 frontier write attempts, the first write failed validation on the compact
schema and the next call fixed it.

**Verdict.** Two of the three failures are harness harm. The third is mostly the model.

1. **The pending-batch rule drops an owed tool action on the final think**
   (`packages/reasoning/src/kernel/loop/pending-batch.ts:65-77`, `:101-107`). `outstandingDeliverableWrites` drains
   the last batch only when it writes a declared file deliverable (`ArtifactProduced` path through `callWritesPath`).
   A requested change made through a named tool is a different case: the exit gate's "make the requested change with
   `X`" item. It never drains, even after the model has fixed the call. Failure class: *the last iteration's owed
   action is discarded*. **Root fix:** drain when the pending batch holds a call to a tool the exit gate still lists
   as owed. Use one act and no LLM call, the same bound as the file case. That way the cap judges the run with the
   write in evidence. Owner: **kernel-warden**. Pin: a capped run whose last think makes an owed non-file write gets
   `drained`, not `dropped`.
2. **A harness refusal advances the model's stall clock, and the stall exit hands off with owed work untried.**
   `repetition_guard`'s information-yield rule (`packages/reasoning/src/kernel/capabilities/act/guard.ts:663-678`)
   refuses calls with distinct arguments because results for *other* arguments repeated. `nextStalledCount`
   (`packages/reasoning/src/kernel/assessment/guard-adapters.ts:154-164`, called at
   `packages/reasoning/src/kernel/loop/turn-guard-operations.ts:501-507`) counts each refused iteration as a stall.
   `disposeExit` (`packages/reasoning/src/kernel/loop/exit-gate.ts:554-565`) then gives one deny and a handoff, though
   the owed write was never attempted and budget was left. A stall handoff can only ship gathered text, and that can
   never do the requested change. Failure class: *the harness counts its own refusal as the model's lack of
   progress*. **Root fix (boundary):** an iteration whose non-meta calls were all refused by a guard holds the stall
   count, as a meta-only pass already does. Feed it the same way as `isMetaOnlyPass`. Do not loosen the yield rule in
   the same cycle. Owner: **kernel-warden**. Pin: two refused repeat calls, then a meta call, do not reach the stall
   threshold.
3. **Run `01M8TDVCW…` is the model.** It wasted 7 todo-only iterations, sent one call per iteration, and searched for
   a tool that does not exist. The harness contributes overhead only. The todo tool's result asks for a `start` and a
   `done` per row (`packages/tools/src/skills/todo.ts:179`). Model-written lists are refunded at most 2 per pass.
   Fewer bookkeeping turns (no `start` prompt, or a refund that covers a todo call batched with real work) is a
   **measure** item for an ablation, not a defect.

**Disclosure default (2026-12-01, capable tier = discover).** It is not the cause. `mcp-auto` uses the tier default,
yet every allowed tool was on the floor at iteration 0 (no `discover-tools` call), and it still failed through
mechanism 2. In `mcp-discover`, the explicit `discover` arm cost 1-2 iterations. That was not decisive: run
`01M8TDTKS…` would have passed with the dropped call drained. The compact schema for the owed write (787 tokens,
`presentation: compact` with 1,581 of the 4,000-token schema budget spent) cost one failed write in 3 of 4 frontier
attempts. That is a secondary **measure** item: show the owed tool's full schema while the budget allows.

**Would the later commits change these outcomes?** No. `49b5f2de6` changed only the following: F1 (a failed call is
cleared by a same-batch or later write success), F2 (side-effect guard), F3 (an identical repeat gets the cached
result) and F4. None of them applies here: no write succeeded, the refused searches had distinct arguments, and
`side_effect_guard` never fired. It did not touch the pending-batch rule, the stall counter or the exit gate.
`7eec68e70` and `31d360099` change the text-call parser. gemini-3.5-flash replied in native function calls on every
iteration, so they do not apply.

**Instrument note (harness-warden's own).** `rax-diagnose attribute` labels `01M8TDTKS…` as
`environment:budget-cap`. The decisive event is a `pending_batch` drop of an owed write the model had just fixed.
That is `harness:tool-call-dropped`, which attribution already knows. The budget-cap reason should check for a
dropped owed write before it blames the budget. This is a `packages/diagnose` fix for harness-warden in a later
mission (out of this brief's scope). After it, re-run `attribute --all` on the reference corpora.
