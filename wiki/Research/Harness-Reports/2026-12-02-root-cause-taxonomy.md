---
type: harness-report
status: complete
created: 2026-12-02
tags: [spike, zero-token, root-cause, taxonomy, attribution, cogito, qwen3, gemma4, h3]
---

# Root-cause taxonomy of the recent H3 failures (track S2)

**Owner:** harness-warden. **Program:** `wiki/Planning/Implementation-Plans/2026-12-02-harness-leverage-spike-program.md`, track S2.
**Question:** for every failure reason with 2 or more runs on a target tier, what did the model need that the harness did not give it, which structural mechanism would fix that at the root, and what is its ceiling?
**Method:** zero tokens. No model calls, no framework edits. `rax-diagnose attribute` on every run, then the traces were read for 2-3 decisive runs per reason, then zero-token spikes for each hypothesis. Scripts: [scripts/](2026-12-02-root-cause-taxonomy/scripts/). Run them from the repo root; `attr.ts` writes the per-run rows that the other scripts read.

## Verdict

- **Most "model" failures have a harness-controllable root.** The top reason, `model:had-evidence-wrong-output`, is mainly one class on these tiers: **aggregation done in the model's head** (means, sums, group-bys over 20-50 CSV rows). That class covers 4 of the 12 H3 tasks. cogito:8b gets the mean wrong in 16 of 16 h3-required-tools runs and `totalUnits` wrong in 16 of 16 h3-plan-only runs. The compute route that should catch it is closed: cogito:8b made 0 successful `code-execute` calls in 31 tries.
- **The largest lever is a computed table profile** (row 1). It is task-blind: per-column sums and means, per-group stats, cross-counts. On all 4 tabular fixtures it holds the answer-bearing number (spike below). Upper ceiling: cogito:8b +14pp, gemma4:e4b +7pp, qwen3:14b +4pp. The rescue rate (does the model copy the value?) is not anchored and needs a live fork-replay spike.
- **The highest-confidence lever is cheap.** Widen the write-before-read guard (row 2) from index-paired outputs to any write in the round that first reads its input. qwen3:14b fails h3-required-tools 7 of 9 times because of this alone: it writes `0.00` in the same round as its first read of `readings.csv`, then answers the correct `21.83` without rewriting the file. Ceiling: qwen3:14b +5.5pp. The fix is deterministic.
- **Leads checked:**
  - **rw-2 truncation is real but not the cause.** In all 5 cut runs, the cause is the same harness fault: a guard refusal of the same-round `file-write` took the projection's "latest result" slot. That demoted the CSV to the 1,200-char budget for older results. But 33 of 39 failed rw-2 runs wrote their analysis with the full CSV in view, and still picked the discount. So the accuracy ceiling of the truncation fix is about 0.
  - **The rw-7 shell mismatch is an instrument fault.** The task asks for `bun test`, but the tool surface has no shell. It also causes a harness false veto: gemma4:e4b solves rw-7 6 of 6 times (graded 1.0), and the run still ends as `failure`.
  - **Iteration-cap exits are not a failure source here.** 3 runs ended at `max_iterations`, and all 3 were solved.
  - **Thinking runaway is a qwen3:4b canary issue.** It caused 6 cell-cap aborts on rw-7. qwen3:14b had 1 runaway turn.

## Corpus

496 runs from 5 local corpora (traces are gitignored, under `packages/benchmarks/benchmark-traces/`):

| corpus | dir | tiers (runs) |
|---|---|---|
| release HEAD `ef7bd581b`, seed 5000 | `h3-release-head/`, `h3-release-head-14b/` | qwen3:4b (60), cogito:8b (60), qwen3:14b (36) |
| v0.20 HEAD `49b5f2de6`, seed 2000 | `h3-v020-head/` | qwen3:4b (60), cogito:8b (60) |
| act-or-answer ablation, seed 3000, both arms | `aoa-retry-seeded/{off,on}/` | cogito:8b (72), gemma4:e4b (72), qwen3:14b (76) |

Solve rate (graded 1.0) per tier and task, all corpora pooled (`scripts/rates.py`):

| task | cogito:8b | gemma4:e4b | qwen3:14b | qwen3:4b |
|---|---|---|---|---|
| h3-plan-only | 0/16 | 4/6 | 9/9 | 9/10 |
| h3-required-tools | 0/16 | 6/6 | 2/9 | 9/10 |
| h3-todo-heavy | 7/16 | 6/6 | 9/9 | 10/10 |
| rw-2 | 0/16 | 0/6 | 1/13 | 0/10 |
| rw-3 | 2/16 | 2/6 | 5/9 | 2/10 |
| rw-6 | 5/16 | 6/6 | 0/9 | 2/10 |
| rw-7 | 0/16 | 6/6 | 8/9 | 3/10 |
| rw-9 | 13/16 | 6/6 | 7/9 | 10/10 |
| ab-trap-4/5, h3-continuation, h3-exact-value | all solved | all solved | all solved | all solved |
| **total** | 91/192 | 60/72 | 77/112 | 85/120 |

**Ceiling arithmetic.** Each tier's ceiling is in pp of its suite solve rate: the sum over tasks of (failing share × fire rate × rescue assumption), divided by 12 tasks. The rescue assumptions are stated per row. "Copy a computed value" uses 0.6, the same unanchored figure as S1. "Interpret a computed view" uses 0.25. "Reissue a refused write" uses 0.85, because the model already holds the right value. Every ceiling is an upper bound until a live spike anchors its rescue rate.

## Attribution reasons (count ≥ 2 on a target tier)

From `rax-diagnose attribute`, all corpora pooled. The aoa `on` arm ran with act-or-answer retry enabled; it does not change the classes below.

| reason | cogito:8b | gemma4:e4b | qwen3:14b | qwen3:4b (canary) | root-cause rows |
|---|---|---|---|---|---|
| `model:had-evidence-wrong-output` | 66 (plan-only 16, required-tools 15, rw-3 14, rw-7 12, rw-2 7, todo 2) | 12 (rw-2 6, rw-3 4, plan-only 2) | 13 (rw-2 6, rw-3 4, rw-9 2, rw-7 1) | 19 | 1, 6, 12, 13 |
| `model:fabrication-vetoed` | 17 (rw-6 9, rw-2 8) | 0 | 14 (rw-6 9, rw-2 5) | 8 | 4, 3 |
| `model:evidence-not-gathered` | 7 (todo 6, rw-7 1) | 0 | 7 (required-tools 7) | 0 | 2 |
| `harness:false-veto` | 4 (todo 2, rw-6 2) | 8 (rw-7 6, rw-6 2) | 0 | 0 | 5 |
| `model:ignored-guidance` | 5 (rw-6 2, rw-7 2, required-tools 1) | 0 | 0 | 0 | 8, 10 |
| `unattributed` | 3 (rw-9) | 0 | 0 | 0 | 11 |
| `environment:run-aborted` | 0 | 0 | 1 | 7 (rw-7 6) | 9 |
| `harness:evidence-truncated` | 1 | 0 | 0 | 1 | 3 |

## Ranked table

"Controllable?" asks whether the harness can change what the model receives or what the run does. **H** = harness-controllable. **M** = model capability. **I** = instrument (the benchmark or the attribution, harness-warden's own packages).

| # | failure class (reason, tiers: runs) | root cause: model needed vs harness gave | ctrl | mechanism (structural) | home module (owner) | ceiling pp: cogito / gemma / qwen3:14b / qwen3:4b | falsifying spike | conf |
|---|---|---|---|---|---|---|---|---|
| 1 | **Aggregation in-head on tabular evidence** (`had-evidence-wrong-output` on required-tools, plan-only, rw-3, rw-2: cogito 52, gemma 12, qwen3:14b 10, 4b 17) | Needed a mean, sum or group-by over 20-50 rows. Got the raw CSV and a closed compute route: `code-execute` runs in `/tmp`, so relative paths fail (S1 F2). pandas is absent. cogito sends Python without the `language` label. plan-execute routes the computation to a tool-less "analysis" step (`plan-prompts.ts:237`). | H | **Computed table profile.** When a tool result parses as a table, the harness attaches task-blind stats: per-column sum, mean, min, max; per-group n, sum, mean for low-cardinality columns; cross-counts. Both the kernel projection and plan-execute prior results render it. | `packages/reasoning/src/assembly/result-store.ts:130` (`preview()` is already structure-aware for markdown; add a tabular view), consumed by `assembly/stages/project-results.ts` and `strategies/planning/prior-results.ts:49` (reasoning-warden) | **14.0 / 7.1 / 4.1 / 6.6** (upper) | **Zero-token done:** `profile.py` on the 4 fixtures puts the answer value in the profile every time: `temp mean=21.83`; `qty sum=461`, `rows=24`; `department=Engineering salary.mean=144600 performance_score.mean=2.68`; `date=2025-03-10 by sku: ELEC-4K-TV-001:8` vs `2025-03-11: …:3`. It misses the `qty<10` filter. **Next:** M1 fork-replay of each authoring request with the profile appended (cogito 16, gemma 6, qwen3:14b 9 requests). Kill if the copy rate is below 30%. | value present: high; rescue: low |
| 2 | **Blind write in the round that first reads its input** (`evidence-not-gathered`, qwen3:14b 7; cogito todo 4) | Needed the file content composed after the read. Got the write executed in the same round, so the content was decided before the value existed. The tool gate also refused the `code-execute` sibling call. The existing guard covers only index-paired outputs (`notes-N` → `out-N`). | H | **Write-needs-its-input guard.** Refuse a write to a task deliverable that is composed in the round that first reads a task-listed input (any input, not only index-paired). Also refuse a write to a paired output whose input was never read (cogito todo-heavy). One refusal text; the model reissues the write with the value in view. | `packages/reasoning/src/kernel/capabilities/act/batch-read-first.ts:37-53` (`writeBeforeReadRefusal`; drop the `pairedOutputForInput` restriction at :45) (reasoning-warden) | **1.3 / 0 / 5.5 / ~0** | **Zero-token done:** `sameround.py` finds 20 runs with a same-round read+write. 7 are the qwen3:14b runs, all failed, all with `0`/`0.00` written and the right value in the answer. 8 runs are solved (rw-9, rw-6): each would pay 1 extra iteration. `todo.py`: 18 cogito out-N writes before notes-N was ever read (4 runs). **Next:** replay those rounds through a prototype of the widened rule outside `src`, then a seeded qwen3:14b h3-required-tools A/B at k=5. | high |
| 3 | **A guard refusal steals the "latest result" slot** (`evidence-truncated` 2 + 3 `fabrication-vetoed`, all rw-2: cogito 4, 4b 1) | Needed the full 2,533-char CSV. In 5 of 5 cut runs, the tool gate refused the `file-write` sent in the same round as the read. That refusal became the latest `tool_result`, so the CSV got the 1,200-char budget for older results (16 of 45 rows). The next guidance line then said "Required tool calls are satisfied … give your final answer now". | H | The projection treats every real result of the latest assistant round as "latest". Guard refusal observations never take that slot. | `packages/reasoning/src/assembly/stages/project-results.ts:106,128` (`lastResultIdx` / `isLatest`) (reasoning-warden) | ≤0.3 / 0 / 0 / ≤0.1 | **Zero-token done:** `demote.py`: the latest slot held `file-write was not run: required tool(s) file-read are still missing` in 5/5 runs. The rescue is about 0: 33 of 39 failed rw-2 runs had the full CSV and still failed (`trunc.py`). | high cause, low value |
| 4 | **Invented measurements written into the deliverable** (`fabrication-vetoed`, rw-6: cogito 9, qwen3:14b 9, 4b 7; rw-2: cogito 8, qwen3:14b 5) | Needed to report that no benchmark could be run (rw-6's tool surface has no executor). Got a veto only at the terminal step (`deliverable_decision:block`). By then the file with the invented figures is already on disk; the run is marked failure, and nothing asks for a rewrite. | H (when the content is otherwise right) | Run the existing measurement-provenance detector at the write boundary. Refuse a deliverable write that carries a measurement no tool produced, and list the unsourced figures. One detector shared with S1's grounding rework, not a second copy. | detector: `kernel/capabilities/verify/verifier.ts:664`; write-time use beside `kernel/capabilities/act/batch-read-first.ts`; S1 names `verify/evidence-grounding.ts:397` as the grounding home (reasoning-warden) | **2.3 / 0 / 0.9 / 2.5** (rescue 0.5, only runs where invented figures are the sole failing check: cogito 9/16, qwen3:14b 2/9, 4b 6/10) | **Zero-token, not yet run:** apply the detector to every rw-6 and rw-2 `file-write` content in the corpus. Count fires on graded-pass writes; gemma4:e4b solved rw-6 6/6, yet 2 of its runs were vetoed on the answer text, so false fires are likely. Kill if more than 5% of capable-tier passes would be refused. | medium |
| 5 | **False veto: correct deliverable, run ends `failure`** (`harness:false-veto`, gemma rw-7 6; cogito 4; gemma rw-6 2) | gemma4:e4b fixed all 3 rw-7 bugs (graded 1.0). Its `code-execute` call of `bun test` was refused ("is a shell command … Nothing was executed"). Open work then held "the `code-execute` call failed and no later … succeeded" as owed, so the exit gate blocked until a stop guard ended the run as failure, 5-7 iterations later. The other false vetoes come from checks on the chat answer text (continuation intent, invented figures) when the deliverable is a correct file. | H | **Typed "not executed" failures are never owed work.** The tool returns a failure class (input not runnable on this surface: shell input, unsupported language), and open work skips that class. The answer-text vetoes on a correct file deliverable go to S3's per-mechanism harm audit. | `packages/reasoning/src/kernel/loop/open-work.ts:255-261` + failure typing in `packages/tools/src/skills/code-execution.ts` (`shellInputRefusal`) (reasoning-warden, tools-warden) | **0 on H3 accuracy** (H3 `solved` ignores run status). Status flips failure → success on 6/72 gemma runs. | **Zero-token:** count runs where the only owed item is a not-executed failure and the grade is 1.0. Now: gemma rw-7 6/6, `ends.py`. | high |
| 6 | **No-op fix: edit target rewritten unchanged** (`had-evidence-wrong-output`, cogito rw-7 10) | Needed the race fix in `pipeline.ts`: `Promise.all` → sequential awaits. cogito rewrote the file with only the `// BUG` comment removed, in 10 of 10 runs that wrote it, and was told the write succeeded. | H (detection) / M (the fix itself) | A computed check at the write boundary: an edit-target write whose code equals the file as read, ignoring comments and whitespace, gets "unchanged apart from comments: the bug is not fixed". Edit targets are already derived (`derive-inputs.ts`, write side). | `packages/reasoning/src/kernel/capabilities/verify/derive-inputs.ts` (edit targets) + an act guard (reasoning-warden) | **1.6 / 0 / 0 / 0.3** (rescue 0.3) | **Zero-token done:** `noopfix.py` fires on cogito 10/16 runs, all failed. It fires on 0 of 30 target-file writes by gemma4:e4b and qwen3:14b (no capable-tier false fire). **Next:** fork-replay of the write turn with the observation (10 requests). | medium |
| 7 | **Item misbinding on 6 independent items** (cogito todo-heavy: 23 writes with another item's value, 6 runs) | Needed per-item state. cogito wrote out-2 = 16 (notes-3 × 2) and out-3 = 58 (notes-5 × 2). The other three tiers made 0 such errors in 150 writes. | H (structure) | Short term: row 2's never-read clause catches 18 of the 23. Root: per-item decomposition. Each listed item runs as its own isolated read → write sub-pass, so items cannot interfere. | `kernel/capabilities/act/batch-read-first.ts` (short term); per-item fan-out, see `kernel/loop/per-item-deliverables` tests (reasoning-warden) | 1.0 short term; ≤3.3 with decomposition / 0 / 0 / 0 | **Zero-token done:** `todo.py` (counts above). **Next:** count listed-item tasks outside H3 before building decomposition (spike-before-build). | medium |
| 8 | **The task asks for what the surface cannot do** (rw-7 `bun test`; rw-6 "before/after benchmarks") | The rw-7 prompt says "Do not stop until `bun test` exits 0", but the surface has no shell. cogito sent shell input to `code-execute` 17 times (8 runs), gemma 14 times. The repetition guard and the early stop then fire on these calls. rw-6 asks for measurements with no executor on its surface. | I | Suite fix, not a harness mechanism. New task ids with a surface that matches the prompt (terminal on, or the clause reworded). Feeds the M3 suite proposal. | `packages/benchmarks/src/tasks/real-world.ts` (rw-7 :1099, rw-6 :1048) (harness-warden) | n/a (measurement validity) | **Zero-token done:** `codeexec.py` class counts. | high |
| 9 | **Thinking runaway** (qwen3:4b rw-7: 6 cell-cap aborts) | qwen3:4b spends 7,200 tokens thinking with no output. The `thinking-runaway` redirect re-asks the same iteration at the same budget, twice more, and that overruns the 180 s cell. | H | On a no-call `max_tokens` stop, the retry runs with thinking off or capped for that one call (a provider option), not a repeat of the same request. | thinking-runaway redirect in the reason kernel capability + `packages/llm-provider` Ollama options (reasoning-warden, llm-provider warden) | 0 / 0 / ≤0.5 / 2.5 (canary only) | **Zero-token:** `maxtok.py`: 26 no-call `max_tokens` stops on qwen3:4b; every rw-7 abort has 2-3 consecutive 7,200-token stops. qwen3:14b has 1 in 112 runs, so the lever is outside the target class. | medium |
| 10 | **Output budget below the deliverable size** (cogito: 9 runs hit `max_tokens` at 1,200, 7 unsolved) | cogito writes the file body as text (5,100-6,900 chars) before it calls `file-write`. The 1,200-token output budget cuts the turn before any call. | H | Size the output budget to the outstanding deliverable when a write is still owed. The budget is a per-class profile value. | output-budget resolution in the reason kernel capability (`wire-request.outputBudget`) (reasoning-warden) | ≤1 / 0 / 0 / 0 | **Zero-token:** `maxtok.py` (9 runs listed). It overlaps rows 4 and 6; the causal share is unknown. | low |
| 11 | **Early stop while a task-named input is unread** (cogito rw-9: 3 `unattributed`) | No HTTP tool on the surface. cogito sends `file-read` on the URL, says it will read `fallback-prices.json`, then `dispatcher_early_stop` ends the run at iteration 4 without that read. | H | Hold an early stop while the task names an unread input. This is the existing untried-route mechanism (opt-in), applied to early stop. | dispatcher early stop + untried route (reasoning-warden) | 0.9 / 0 / 0 / 0 | **Zero-token:** count early-stop terminations with an unread task-named input across the corpus (not yet run). | low |
| 12 | **Red herring over full data** (rw-2: 33 of 39 failures had the whole CSV) | The model needed a per-SKU day-over-day comparison. It saw the uniform 15% discount column and stopped there. | M (row 1 is the only computed lever) | Covered by row 1: the date × SKU cross-counts show the TV going 8 → 3. | (row 1) | in row 1 | (row 1) | — |
| 13 | **Hard fix beyond the model** (cogito rw-7 race; qwen3:14b rw-9 market cap 2) | Capability. | M | none beyond row 6 | — | — | — | — |

## Decisive runs per row (runId, trace seq)

Trace files are `packages/benchmarks/benchmark-traces/<corpus>/<tier>/ra-default/<task>/runN/<runId>.jsonl`. Read any of them with `rax-diagnose attribute <path>` or `replay`.

| # | runs (tier, task) | what the seq shows |
|---|---|---|
| 1 | `01M8TN0V1MYQFQC4VXP7SGM08V` (cogito, required-tools) | #1882: `code-execute` Python fails (`IndentationError`: the tool-call args carry a leading space on each line; the prose copy is clean). #1930: writes `20.53` (truth 21.83). |
| 1 | `01M8V6EMST1B8RBJ06Q7DCKZ5A` (cogito, required-tools) | #2019: `ModuleNotFoundError: No module named 'pandas'`. #2070: writes `20.42`. |
| 1 | `01M8V5GDYVHTZ2MZMSJ9A9K41H` (cogito, plan-only) | #1236: `totalUnits: 442` (truth 461). #1242: low-stock adds SKU-021 (qty 31). Analysis steps run as tool-less `synthesize` calls. |
| 1 | `01M8V5CKYZ556JTW9AYD91YZK3` (cogito, rw-3) | #167: "Engineering … highest average salary ($132,000)" (truth 144,600), Sales and Operations figures invented. |
| 2 | `01M8V9ZEZRZ76ZGT9CE9GTK8QD` (qwen3:14b, required-tools) | #438: one response calls file-read, code-execute, file-write. #444: `tool-gate:block` on code-execute. #459: writes `mean.txt` = `0.00`. #498: answer "21.83". |
| 2 | `01M8VAMYQW342W3CSZD8DRYZG9`, `01M8TX4V9GWXQC41VCRN7VEEFV` (qwen3:14b) | #202 / #45: same blind write (`0.00`, `0`). |
| 3 | `01M8V85GBG58YWSNDQ0Q9WWCXX` (cogito, rw-2) | #840: tool gate refuses the same-round file-write. #858: curator compresses the CSV (2533 > 1200). #862: request holds 16 rows; the answer invents "customer traffic … $42,500". |
| 3 | `01M8TP6MP3MZ1WBKZDQTTMS514` (qwen3:4b, rw-2) | #1777 refusal, #1794 compression, #1830 writes "Payment gateway outage … $250". |
| 4 | `01M8V6B494JFGSSSKH6SE695ZA` (cogito, rw-6) | #755: the report is written. #778: `deliverable_decision:block` lists "1.23 seconds", "0.85 seconds"; the file keeps them. |
| 4 | `01M8V9KQPS700J6031YP4S3X0V` (qwen3:14b, rw-6) | #279 write, #304 block on "45%", "52%". |
| 5 | `01M8TVDV95XZ11ZTV408VZZTTP` (gemma, rw-7) | #470: `code-execute` `bun test` refused (nothing executed). #487-#560: exit gate blocks, then dispatcher early stop. #579: status failure. #582: grade 1.0. |
| 5 | `01M8TVKTJBV913FF9ZGRFRX76T` (gemma, rw-7) | Same pattern through #2065 (`stall_deliverable`), #2068 grade 1.0. |
| 5 | `01M8TS27HEM5Q0A6B8EWJP6R7E` (cogito, todo-heavy) | #1370: outstanding `output-not-continuation-intent` on the answer text; #1373 grade 1.0. |
| 6 | `01M8V5EWRWTCCCV30Y99ZKKK1E` (cogito, rw-7) | #628: `pipeline.ts` written with `Promise.all` unchanged. #652, #700: `bun test` refused. #750+: repetition guard. #825: pipeline check fails. |
| 6 | `01M8TT3Z4GQZ5HM0JTG2F33AKM` (cogito, rw-7) | #2241: same unchanged pipeline write (`tool-call-start`; #2244 is its end). |
| 7 | `01M8V93X768BMKDSFGT747JYVZ` (cogito, todo-heavy) | #1167: `out-2.txt` = 16 (notes-3 × 2). #1264: `out-3.txt` = 58 (notes-5 × 2). |
| 7 | `01M8TT0C2D88T9GX3TT3BFG1RF` (cogito, todo-heavy) | #1281: the guard refuses the placeholder `double_value`. #1306: `out-2.txt` = 34 (notes-1 × 2), then repeated. |
| 8 | `01M8TT3Z4GQZ5HM0JTG2F33AKM` (cogito, rw-7) | #2268, #2292: `language "bash" is not supported`. |
| 9 | `01M8V5RQCEWXE45X7Y5QAZ1E21` (qwen3:4b, rw-7) | #61, #75: two 7,200-token `max_tokens` stops with no call. #88: run aborted at the cell cap. |
| 10 | `01M8TMY00TWYCH2N18H5WY8FCJ` (cogito, rw-7) | #867: `max_tokens` at 1,200 after 5,123 chars of text, no call. |
| 11 | `01M8TMZ9BTN7EAEP3SSKD8ZY64` (cogito, rw-9) | #1091: `file-read` on `http:/localhost…`. #1170: `dispatcher_early_stop:terminate`; `fallback-prices.json` never read. |
| 12 | `01M8V5BTPEJYFWT8QSHABNZ7ZZ` (cogito, rw-2) | #89: analysis names the 15% discount with the full CSV in view. |

## Top-3 recommendation

1. **Build row 2 first: the write-needs-its-input guard.** It is one deterministic change in the module that already owns this class (`batch-read-first.ts`). The model already holds the right value, so the rescue is near certain. It closes the qwen3:14b class (+5.5pp upper) and part of cogito's todo-heavy misbinding. Its cost: 8 of the 313 solved runs in the corpus would pay 1 extra iteration, and none would change content. Verify with the seeded qwen3:14b h3-required-tools A/B, then M1 fork-replay on the 20 matching rounds.
2. **Spike row 1 live before building it: the computed table profile.** It has the largest ceiling on all three target tiers (cogito 14.0, gemma 7.1, qwen3:14b 4.1). The zero-token check passed: the answer value is in the profile on all 4 fixtures. The rescue rate is the open risk. S1 reached the same lever from the other side (profile inside a mismatch message, 8.0pp on cogito). Build one mechanism, not two: profile-on-read makes no detector necessary. **Caveat:** 4 of 12 H3 tasks are CSV aggregation, so this suite over-weights the class. Report the gain per task, and the M3 suite needs non-tabular aggregation tasks before a default-on decision.
3. **Run the zero-token false-fire count for row 4 (write-time measurement refusal), then build it if it passes.** Ceilings: cogito 2.3, qwen3:4b 2.5, qwen3:14b 0.9. It also fixes an honest-claims gap: today a vetoed run leaves the invented figures in the file. The risk is gemma's 2 graded-pass rw-6 runs that the same detector vetoed, so no-harm must be shown first.

Row 3 (latest-slot demotion) and row 5 (typed not-executed failures) are cheap correctness fixes. Neither changes H3 accuracy, so either can land in its own cycle without confounding the three above. Row 8 is mine to fix in `packages/benchmarks` as new task ids, folded into the M3 proposal.

## Instrument findings (harness-warden's own packages; proposals only)

- **H3 `solved` ignores run status.** gemma4:e4b's 6 rw-7 runs count as solved while the user sees `failure` (row 5). A false veto is invisible to the accuracy gate. Proposal: report `delivered-and-reported-success` next to `solved` in `packages/benchmarks/src/h3/report.ts`.
- **Attribution labels the qwen3:14b blind write `model:evidence-not-gathered`.** It is a same-round write. S1 reports the same mislabel (its F1). Proposal: a `harness:blind-batch-write` reason in `packages/trace/src/attribution.ts`, keyed on a write and the first read of its input in one model response.
- **The recorder caps each message at 2,000 chars** (`packages/trace/src/attribution-facts.ts:69`). That hides what plan-execute analysis steps saw: the rw-3 step prompt records as exactly 2,000 chars, although `tokensIn` (1,456) implies the full CSV. Any "did the model see X" check on plan-execute runs is unprovable until the cap is raised or a hash of the full message is recorded.
- **`tool-call-end.ok` is true on failed `code-execute` results** (S1 F2). The class counts in `codeexec.py` therefore classify by error text, not by the flag.

## Limits

- Pooled corpora at three harness commits (`49b5f2de6`, `031328986`, `ef7bd581b`) and three seed bases. Classes are stable across them, but the counts are not one population.
- gemma4:e4b and qwen3:14b have k = 3 to 5 per task. Their rows rest on 6-13 runs per task.
- Every rescue rate is assumed, not measured. Each ceiling is an upper bound until its live spike runs.
- I did not redo S1's value check or nudge-compliance table. Rows 1 and 4 cite it.
