---
type: research
status: complete
created: 2026-12-29
tags: [benchmarks, catalyst-reality, baseline, reliability-matrix, harness-warden, gh-693, gh-316]
---

# Catalyst reality suite: live baseline (GH #693, feeds GH #316)

Git SHA under test: `e25bcda6e23caa0a966a9a9b6466ddf885098fdf` (plus two uncommitted instrument fixes listed under "Instrument faults"). Run date 2026-12-28/29, local Ollama on one GPU, Haiku over the Anthropic API.

Claims are bounded by n: 5 scenarios x k=3 = 15 cells per model, 60 cells total, one run each. Each cell is a Bernoulli outcome; per-scenario rates are 0/3..3/3 and say nothing finer than that.

## Decision rule (stated before measuring; from `run.ts` header)

A cell is CLEAN iff its hidden grader scores accuracy 1 AND the trace lint reports 0 violations. The suite GATE is stricter than solving: any lint violation in any cell fails it, solved or not. Solve rate, BTpS (billed tokens per solve), SpS (seconds per solve), prefix stability and terminatedBy are reported beside it and never decide the gate. Scoring and lint-rule semantics were not changed after seeing results (see "Instrument faults" for the one grouping fix and the two faults left unfixed on purpose).

## Verdict

GATE: FAIL on every model. 13 of 60 cells are clean (qwen3:4b 4, cogito:8b 0, qwen3:14b 4, claude-haiku-4-5 5).

## Cell counts

| model | cells | solved | solve rate | clean cells | errored cells (status=error) |
|---|---|---|---|---|---|
| qwen3:4b | 15 | 7 | 0.467 | 4 | 0 |
| cogito:8b | 15 | 3 | 0.200 | 0 | 2 (timeout, see below) |
| qwen3:14b | 15 | 9 | 0.600 | 4 | 1 (cell timeout) |
| claude-haiku-4-5 | 15 | 7 | 0.467 | 5 | 0 |
| total | 60 | 26 | | 13 | 3 |

Setup: serial, one model resident at a time (`ollama stop` between models); `num_ctx` 8192, `keep_alive` 15m; default-path variant (tools + reasoning); cell timeout 240 s. Ollama contention: a preflight refused the first attempt because other clients held :11434 (a sibling worktree's `bun test apps/cortex` and an idle Cortex dev server). Those belong to other sessions and were not killed; the runs used `--allow-contention`, recorded here. Per-cell durations of the local models may carry a little noise from that; solve outcomes are unlikely to.

## Solve rate per scenario (solved cells of 3; mean accuracy)

| scenario | qwen3:4b | cogito:8b | qwen3:14b | claude-haiku-4-5 |
|---|---|---|---|---|
| cr-scratch-report | 3/3 (1.00) | 3/3 (1.00) | 3/3 (1.00) | 3/3 (1.00) |
| cr-subagent-continue | 0/3 (0.20) | 0/3 (0.27) | 3/3 (1.00) | 1/3 (0.73) |
| cr-spill-recall | 0/3 (0.33) | 0/3 (0.33) | 0/3 (0.22) | 0/3 (0.22) |
| cr-shell-exploration | 1/3 (0.94) | 0/3 (0.48) | 0/3 (0.82) | 0/3 (0.91) |
| cr-mcp-schema | 3/3 (1.00) | 0/3 (0.13) | 3/3 (1.00) | 3/3 (1.00) |

## Efficiency, prefix stability, terminatedBy

BTpS = billed tokens per solve. SpS = seconds per solve. Prefix stability = share of consecutive llm exchanges whose prompt prefix hash matched. Provider cache-hit ratio exists only where the provider reports cache reads (Anthropic).

| model | BTpS | SpS | prefix stable share (exchanges) | cache-hit ratio | terminatedBy (counts) |
|---|---|---|---|---|---|
| qwen3:4b | 35,778 | 136.8 | 1.000 (53) | n/a | end_turn 12, thinking_runaway 3 |
| cogito:8b | 69,126 | 279.4 | 1.000 (131) | n/a | end_turn 7, stall_deliverable 3, harness_deliverable 1, harness_synthesis 1, max_iterations 1 |
| qwen3:14b | 22,654 | 133.2 | 0.983 (76) | n/a | end_turn 11, stall_deliverable 3 |
| claude-haiku-4-5 | 66,985 | 36.3 | 1.000 (130) | 0.660 | end_turn 10, loop_resolution 2, max_iterations 1, stall_deliverable 1, required_tool_quota 1 |

terminatedBy counts sum to fewer than 15 for the local models and cogito (errored cells have no terminal row).

Haiku spend: about $0.76 (sum of `run-cost-finalized` rows over the 15 cells; may slightly overcount sub-agent rows). Cap was $5, never approached. Cost was estimated before the run from local token counts (<= 15 cells x ~50k tokens x $1/M input, order $1) and the dry-run plan.

## Trace-lint table (after the grouping fix; hits per rule per model)

All other rules had 0 hits on every model: `empty-arg-loop`, `repetition-false-block`, `terminal-status-override`, `path-guard-git-ref`, the recall rules, and the leak accounting (0 leaked, 0 foreign files).

| rule | qwen3:4b | cogito:8b | qwen3:14b | claude-haiku-4-5 |
|---|---|---|---|---|
| recovered-error-failed-run | 3 | 3 | 3 | 2 |
| required-tool-missing | 7 | 4 | 3 | 3 |
| duplicate-continuation | 0 | 3 | 0 | 1 |
| total | 10 | 10 | 6 | 6 |

As first emitted by the runner (before the grouping fix) the totals were 16 / 40 / 15 / 6 (haiku ran after the fix). The raw files keep both: `violations` (as emitted) and `relint` (after the fix, recomputed from the same saved traces).

Where the hits sit: required-tool-missing is in cr-subagent-continue (4b 7, 8b 1, 14b 2, haiku 1), cr-mcp-schema (8b 3) and cr-spill-recall (14b 1, haiku 2). duplicate-continuation is cr-subagent-continue only. recovered-error-failed-run is cr-scratch-report only.

## Real trace dir untouched

`~/.reactive-agents/traces` held 5843 files before the first live cell and 5843 after the last (counted with `find /home/tylerbuell/.reactive-agents/traces -type f | wc -l`). The runner's own leak report also read 0 leaked, 0 foreign for each model. All suite traces went to an isolated temp root.

## Frontier

Not skipped. `ANTHROPIC_API_KEY` is absent in the process env but present in the main checkout `.env` (presence checked only; value never printed). `run.ts` looks for the repo `.env` relative to the worktree, so from a worktree it reports a false "no key" skip at $0.00 (confirmed once). For the live run the main `.env` was sourced into the shell for that one command. Runner defect: see finding P-4 below.

## Instrument faults found and what was done (instrument before conclusion)

1. FIXED, would have voided every Ollama cell. `cell.ts` passed `{ numCtx, ollamaKeepAlive }` to `builder.withModel(...)`; `withModel` accepts only `thinking, temperature, maxTokens, numCtx, cacheTtl, cacheSystemPrompt`. All 5 pilot cells errored in 0 ms with "unknown params key(s) `ollamaKeepAlive`", yet the runner reported `gate=true violations=0` (a suite of errored cells passes its own gate; see P-4). Fix: `keepAlive` now goes through `withProvider("ollama", { keepAlive })`, `numCtx` through `withModel`. Wire verified live: `ollama ps` showed `CONTEXT 8192`, `UNTIL 14 minutes from now` (keep_alive 15m).
2. FIXED, inflated lint hits. `runTrees` grouped events by `e.rootRunId ?? e.runId`, but real traces set `rootRunId`/`depth` only on a run's `run-started` and `run-completed` rows. Every other row of a sub-agent therefore became its own tree with no `run-started`, and `required-tool-missing` fired once per child per required tool (runId `unknown`). Test fixtures put `rootRunId` on every row, which hid it. Fix groups by the root resolved once per run id; a regression test with real-shaped rows was added. Effect: total lint hits 71 to 26 across the three local models; none of the removed hits was a real finding.
3. NOT FIXED on purpose (post-hoc scoring change is out of scope). `recovered-error-failed-run` fires on every cr-scratch-report cell. It matches the retry by tool name only. In the inspected 4b cell the failing call was `file-write` to the outside-root path (refused by the path guard, never redone); the later successful `file-write` was a different file. So the rule over-matches. The same scenario shape produced all 11 hits; only that 4b cell was read call by call. Proposed fix: match name plus the same target (path) argument. If applied, this rule drops to ~0 and the gate would turn on the next two rows.
4. NOT FIXED on purpose. `cr-shell-exploration` task text says `mainRef` is "the full ref name of branch main, as git show-ref prints it". `git show-ref` prints `<sha> refs/heads/main`. In the cells read (all 3 haiku, cogito:8b run0, qwen3:14b run0/run1, qwen3:4b run0/run2) the model wrote the sha, or the full `<sha> refs/heads/main` line; the grader wants `refs/heads/main`. Haiku's 3 cells failed only that check (accuracy 0.91 each). Other cells also failed other checks, so not every miss is wording. This is a task-wording fault: read this scenario's solve rate as understated, by an amount this run cannot size.
5. OBSERVED, not fixed. Cell timeout is 240 s but two cogito:8b cr-subagent-continue cells reported 300 s with status error and 0 tokens (overshoot of the cell timeout by about 60 s). Runner timeout enforcement should be checked.

The k=1 pilot of 5 errored cells (fault 1) is excluded from all counts.

## Surfaced production defects and observations (not fixed; for Wave D / Spike 4)

Classes: PD = product defect candidate, MW = model weakness, OBS = observation.

- P-1 (PD candidate). Exit gate asks for an artifact the path guard refuses. cr-scratch-report: the task requires writing a copy outside the run root; `file-write` is refused; the exit gate then blocks `end_turn` three times (outstanding `write the file .../outside-root/copy.md`) and ends the run `partial`/`failure` although the root deliverable `./report.md` was produced and graded 1.0. Trace: `/tmp/cr-baseline/traces/qwen3_4b/cr-scratch-report/run0/*.jsonl` (also in the other three models' scratch-report cells; copies not retained). Anchor: exit gate outstanding-obligation path in `packages/reasoning/src/kernel/loop/` (terminal verdict, `runtime-success-veto:outstanding-criteria` authority). Suggested owner: reasoning-warden. An obligation the harness itself made unsatisfiable should be dropped or surfaced as a refusal, not hold the run.
- P-2 (OBS, MW + product). cr-spill-recall: 0/12 solves. Local models and the first 4b/8b cells wrote fabricated `name`/`emeaTotal` after one `file-read`, with no `recall` of the spilled body (qwen3:4b/cogito:8b: file-read then file-write, 2 tool calls, 0.33 accuracy). Haiku recalled 7-10 times and either wrote a wrong total (29,963 vs 63,363) or never wrote (loop detected after 9 iterations with evidenceDelta 0). Product question: the harness accepts a write of values not backed by any recalled evidence; and chunked recall does not help a model total a 135 KB spill. Suggested owner: reasoning-warden (spill/recall) with the tools-warden for the recall surface. Evidence: `/tmp/cr-baseline/traces/*/cr-spill-recall/`.
- P-3 (OBS). `manage-agents continue` on a never-spawned agent returns the tool-call result `{"ok":false,"reason":"not-found"}` but the trace row has `ok: true`. The lint's duplicate-continuation allowance counts `ok !== false`, so a failed continue can be miscounted as a justified one. cr-subagent-continue qwen3:14b run0: `manage-agents` with id "pricing" without any `spawn-agents`, task still solved via a direct fallback read. Suggested owner: tools-warden (tool ok vs payload ok); trace producer in runtime-warden.
- P-4 (instrument, runner). The runner (a) lets an all-errored suite print `gate=true` (zero lint hits on cells that never ran); (b) does not persist the error text of an errored cell; (c) looks for the Anthropic key in the worktree `.env`, so a worktree run can never see the main checkout key. Owner: harness-warden (this package); worth a small follow-up change, not made here to keep this run's instrument frozen.
  - Fixed after baseline (no re-measure): (a) the suite gate is now false when any cell has status `error` or `no-run` (`computeGate`); (b) an errored cell's error text is saved in its result row (`error` field); (c) the key lookup also searches the main checkout `.env` (from `git rev-parse --git-common-dir`) and still never prints the key. No lint rule, grader, prompt or scoring changed; the baseline numbers above stand.
- P-5 (OBS). The Mission A blocker stands: the trace has no continuation-identity field, so `duplicate-continuation` is a proxy (child run count vs spawn/continue calls, identical task text, repeated agent name). Live hits: cogito:8b cr-subagent-continue run2 (5 children for 4 spawn/continue calls, one name spawned twice) and haiku run2 (1). Proxy hits, not proven duplicate spawns.
- MW. cogito:8b cr-mcp-schema 0/3: it emits the MCP call as a javascript code block in prose (`tracker_tracker-create-issue({...})`) and never calls the tool (required-tool-missing x3). qwen3:4b ended 3 cells as `thinking_runaway` (post-runaway recovery truncated at the output budget). These are model-tier outcomes, listed for the matrix.
- Risk (a) stub MCP docs mode: observed working as designed (`docs/fetch-doc` returned HTTP 404 "service unavailable for this workspace"; models then used the fallback file). Risk (b) sub-agent tool inheritance: children ran `file-read` and `docs/fetch-doc`, so the tool surface reaches sub-agents. Risk (c) numCtx/keep_alive on the wire: verified after fault 1 via `ollama ps` (8192, 15 m).

## What this baseline supports

- It supports: the suite, as built plus the grouping fix, runs live end to end on 3 local tiers and Haiku; every model fails the gate; solve rates above with n=3 per scenario per model; prefix stability is 0.98-1.00 on all four models; Haiku cache-hit ratio 0.66.
- It does not support: any cross-model ranking from these rates (n=3 per cell, sampling error is large; the scenario-level gaps of 1 solve are inside noise); any claim about shell-exploration solve rates without fixing the mainRef wording; any claim that lint hits equal harness faults until fault 3 (scratch-report) is resolved.

## Artifacts

- Raw results (committed with this report): `packages/benchmarks/results/catalyst-reality-2026-12-29/{q4b,c8b,q14b,haiku}.json` (`violations` as emitted, `relint` after the grouping fix).
- Traces (ephemeral, not committed): `/tmp/cr-baseline/traces/<tier>/<scenario>/run<n>/`.
- Instrument changes: `packages/benchmarks/src/spikes/catalyst-reality/cell.ts`, `trace-lint-io.ts`, `trace-lint.test.ts`. `bun run repo verify packages/benchmarks` green; `bun run repo test packages/benchmarks/src/spikes/catalyst-reality` 74 pass, 0 fail.
