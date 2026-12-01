---
type: harness-report
status: complete
created: 2026-12-01
tags: [harness, rax-diagnose, failure-modes, coverage, release-gate, cortex, local-models]
---

# Failure-mode coverage map: 14 days of traces vs. the fixes on dev (2026-12-01)

Owner question (2026-12-01): before release, are the failure modes in recent traces fixed at the root? Every trace in the window was recorded with **older code**. This map says which pinned change addresses each mode. It does not measure a live improvement. Where a fix exists but no trace has run on it, the row says so, and the re-run list at the end names the check.

## Method

- **Corpus:** every `*.jsonl` under `~/.reactive-agents/traces/` modified in the last 14 days (2026-11-17 to 2026-12-01). That is 554 files and **598 runs**, because a reused runId file such as a Cortex Continue holds several segments.
- **Instrument:** `rax-diagnose attribute --all` and `cause --all` from `packages/diagnose/src/cli.ts` on today's `dev` (trace dist rebuilt). Per-run rows came from `attributeDirectories` and `classifyDirectories`. A zero-token scan of the raw events found loop shapes the instrument does not name: identical tool calls, recall of the same key, `[history compacted:` stubs, wire tool count, `tokensIn` / projection window, near-duplicate search queries, and a tool call on a turn that offered no tools.
- **Timing:** run time comes from the ULID. Commit time comes from `git log %cI`. A run is "pre-fix" when it started before the fix commit. Cortex reads `dist`, so a run shortly after a commit may still have run old code. Those rows say "build state unknown".
- **Fix mapping:** each FIXED row names the commit and its test file (the pin). A pin is marked **(cites trace)** when the test names a run id from this window. Otherwise it is a mechanism pin that does not replay the recorded trace.

## Corpus at a glance

| | runs | failed (attribution) |
|---|---|---|
| all | 598 | 200 (harness 46, model 27, environment 115, unattributed 12) |
| real only (`--real`) | 536 | 195 |
| cortex-chat | 333 | 137 |
| user (rax run, scripts, spike) | 217 | 50 |
| cortex-utility | 28 | 5 |
| subagent | 19 | 7 |
| gateway | 0 | 0 |
| no origin (stray sink) | 1 | 1 |

**Gateway:** no gateway-origin run exists in the window, so this map has no gateway evidence.

**Causes (`cause --all`):** none/success 326, aborted 44, success-with-warning 41, paused 38, provider-error 36, budget-cap 22, user-stop 20, ungrounded-success 16, stall-after-work 8, never-engaged 8, strategy-error 7, verifier-reject 6, wrong-tool-arg 6, unexplained 6, bookkeeping-loop 5, tool-failure 4, incomplete-trace 2, terminal-mislabel 2, stall-no-progress 1.

## Coverage map: every attribution reason with ≥ 2 failed runs

Labels: **FIXED** = a commit on dev addresses the root cause, and a pin exists. **FIXED (opt-in)** = fixed only when the caller enables a flag; the default path still behaves as recorded. **PARTIAL** = some runs fixed; the rest need a live check. **OPEN** = no fix on dev (owner named). **MODEL-ENV** = not a harness defect.

| Reason (attribute) | n | Origins | Example ids | Label | Fix + pin / owner |
|---|---|---|---|---|---|
| environment:run-aborted | 62 | cortex-chat 54, user 7, subagent 1 | 01M7MWCTWCQWJHWX146WZQ3M1B, 01M8QXTKE96Z6MA4YKZFJ6X9SD | **MODEL-ENV** (user cancel 43, user stop 19) | Two harness side effects, both covered elsewhere in this map. (a) 6 stopped runs shipped a raw tool result as the answer (01M7NN0P, 01M7NQA5, 01M7P28F, 01M7R7QJ, 01M7TYBXYG, 3631l8iiire4c-cont): **FIXED** 4dac198ec, pin `packages/reasoning/tests/kernel/loop/user-stop-output.test.ts` (mechanism; commit body cites 01M7NQA5, 01M7P28F, 01M7R7QJ). (b) At least 6 of these runs were stopped by the user during a research loop: see the unnamed shapes section. |
| environment:provider-error | 36 | cortex-chat 18, user 14, cortex-utility 4 | 01M7NFDXZK25VAYFN2BGPKQ9VB (auth), 01M8QX42KBMPB019FFRD2XAJRQ (malformed) | **MODEL-ENV** | auth 17, quota 6, token-rate 3, malformed-output 2, other 8. Watch: 01M8QK8110 (gpt-oss-120b, token rate exceeded) shipped **81 tool schemas**. 87ab67ab3 bounds schemas in index mode only, so a re-check on a hosted tier is open. |
| harness:ungrounded-success | 16 | user 16 (coding spike) | 01M8QJ657HJK3VYXGN8594VC9N, 01M8QKBAYSM103WAM55EA8P3T5 | **FIXED (opt-in)** | N1 cf3b920fa (+ e9a38b74e, 303aa0742), pin `packages/reasoning/src/kernel/capabilities/sense/action-grounding-gate.test.ts` **(cites 01M8QJ657H, 01M8QJCBYP, 01M8QJ8WW4)**. All 16 ran 01:03–01:28Z; N1 landed 02:28Z, and their `run-started.config` has no `actionGrounding` key. **The default is still off**, so a default run still reports success. Two sub-causes: 7 qwen2.5-coder:7b runs are text-parse tool calls never executed, **FIXED** N2 101cc3870, pin `packages/reasoning/tests/kernel/text-parse-recorded-reply.test.ts` (cites 01M8QKBDS9, same cell family). 1 run with a 46 KB repetition (01M8QKF4925NV5QTXJV377ZDMW) is **FIXED** by N4 ec3927ee0 + 82cdb65d1, pin `packages/reasoning/tests/kernel/reason/max-tokens-bounded-escalation.test.ts` **(cites it)**. Rows 2 and 3 of the re-run list check this live. |
| environment:budget-cap | 15 | cortex-chat 13 | 01M7RV8CT2P60Y1JZ9JMEARYQT, 01M7TERZAVP2RS489WEBJ3HY7H | **MODEL-ENV** (Cortex caps of 1 to 16 iterations) | 2 runs (01M7T8HRT4, 01M7TERZAV) ran on a 2048-token budget, a since-fixed harness fault (see "2048-token window" below). |
| unattributed | 12 | cortex-chat 10 | 01M7SZDHSFASHYZ4AZ602DGNAQ, 01M8QM1ZDFZNFCQ3A87W046AAJ | **OPEN**, harness-warden (instrument) | unexplained 4, tolerated-partial 3, verifier-reject/tool-evidence-present 2, incomplete-trace 2, aborted/defect 1. This is down from the 16 in the brief after 3c34b2f39 and 324cce527. These runs say nothing about framework health until the instrument decides them. |
| model:fabrication-vetoed | 9 | cortex-chat 7, subagent 2 | 01M7T88PN63EWV275WZ3H652DF | **MODEL-ENV** | The veto worked as designed. 2 runs (01M7T4RC, 01M7T4XD, gemini-flash-latest) ran on the 2048-token budget, which confounds the model verdict. That fault is **FIXED** (3f412b170). |
| harness:strategy-error | 7 | cortex-chat 7 | 01M7RTWQTAYQQDDMYJX1DG7ZM2, 01M7RWEF21SK14JBECYD7DRMFF | **FIXED** | 5 config-refused (code-action cannot honor `detach` approval), all 02:41–02:58Z on 11-19: 02b802193 (04:36Z) + c898754ce (Cortex up-front conflict check), pins `packages/reasoning/tests/strategies/code-action-approval-scope.test.ts`, `apps/cortex/server/tests/strategy-conflict-guard.test.ts` (mechanism). 2 reflexion synthesis-failed (03:07Z, 03:08Z): ee18ee5b2 (04:27Z) + eeedb8f50, pins `packages/reasoning/tests/strategies/reflexion.test.ts`, `strategy-run.test.ts` (mechanism). |
| model:never-engaged | 6 | user 5, cortex-chat 1 | 01M8QJNMPPEV2P9YC1KQVBT4HA | **MODEL-ENV** | 3 cogito:8b spike runs wrote tool calls as fenced prose on native FC. N2 covers the text-parse path only. 1 run is `test-model` (fixture). |
| model:wrong-tool-arg | 6 | cortex-chat 5, subagent 1 | 01M7T6MD8Q2FQ0NPS03EHFXYJZ, 01M7SZPWPNY8HW8W2W38KRWZVC | **PARTIAL** | 4 umami `get_website_metrics` runs had a harness contribution. The model never saw the `type` enum. 3 of the 4 ran on the 2048-token budget, and the 13:23Z/13:25Z runs hit the old "called N times" refusal. Fixes: f79093628 (full MCP parameter schema), pin `packages/tools/tests/mcp-input-schema-seam.test.ts` (cites 01M8QTCZ80); a591f253e (rejected-args error shows real params), pin `packages/reasoning/tests/kernel/validation-error-recovery.test.ts` (cites 01M8QTCZ80); ed3c9be2d / d38edf88a (repetition backstop), pin `packages/reasoning/tests/strategies/repetition-backstop-run-budget.test.ts`; 3f412b170 (window). The other 2 are **MODEL-ENV**: 01M7TEAWTF (the youtube MCP server rejects its own `next_cursor`) and 01M7TDNVY8 (`list-directory docs`, a directory that does not exist). |
| harness:tool-not-offered | 6 | cortex-chat 4, subagent 2 | 01M8QV2GWRTQ8D5SPDABCDEAE5, 01M8QX2AECZ0V4WW7K6A5YNHNW, 01M7TDTVQ1RFYP5V58BZHF13MA | **OPEN** | See OPEN #1 for the 4 Cortex runs and OPEN #6 for the 2 subagent runs. The 4 Cortex runs are **not** a disclosure gap: the zero-tool request was the harness answer turn. |
| model:bookkeeping-loop | 5 | cortex-chat 5 | 01M7T84BKRW64TD0HQA6E8GHSP | **FIXED** (harness contributor) | 1e24661de (one synthesis call from unread results), pin `packages/reasoning/tests/strategies/final-pass-unread-results.test.ts` **(cites 01M7T84BKRW6)**; 88c9957b7 (to-do rows reconciled from evidence), pin `packages/reasoning/tests/kernel/seam-checklist-evidence.test.ts`. All 5 runs predate both. 2 ran on the 2048-token budget. |
| harness:stall-after-work | 4 | cortex-chat 4 | 01M7MXP263N44MPM6B85D2H4JZ, 01M7N2EMH2GEXA333HBHF0VPP3 | **OPEN** (same class as OPEN #1) | These are 11-17 mimo gh-cli runs. 01M7N2EMH2 shows the same tool call on a turn that offered no tools. No pinned fix targets this shape, and it recurs on 12-01 (4 runs). |
| harness:premature-stop | 4 | user 4 | 01M7NS6F4M7CRFA059WG18PJWB | **MODEL-ENV** (caller config) | These are golden-run recordings (`/tmp/ra-golden-*`) with `maxIterations: 2`. The harness stopped at the caller's cap. This is not a defect. |
| harness:honest-decline-mislabeled | 3 | user 2, cortex-chat 1 | 01M8QJKKB3T2C12XEFQ49F89JF, 01M8QM2J5ZTJZDNNA1YMAM3S0E | **OPEN** (low), kernel-warden | Every real tool call failed, and the model said it could not proceed. The verifier then graded the answer `output-not-shallow-giveup` → failure, not abstained. a93c6dd46 covers only the always-failing **required**-tool case. The root cause of 01M8QM2J is a Notion schema mismatch, which f79093628 addresses. |
| environment:tool-failure | 2 | cortex-chat 2 | 01M7MVYW69RGJY1QF4Y2CW0XNN, 01M7TDGZ8XAK2T1SGH3K6VGT5A | **MODEL-ENV** | Shell refused by policy. Repeated a call missing a `command`. |
| harness:evidence-truncated | 2 | cortex-chat 2 | 01M7RWCQ2ANAMAM7P89KTRXP44 (segment 2), 01M7TDWEHVQZ6M2RBS712EM8KZ | **PARTIAL** | Fixes: 0b257a355 / c41582f41 (recall and re-fetch return the full stored result), pin `packages/reasoning/tests/kernel/capabilities/act/duplicate-refetch.test.ts`, `recall-full-read.test.ts`; 8c0d95e6d, pin `packages/reasoning/tests/kernel/carried-thread-scratchpad.test.ts`; 87ab67ab3 (compaction digests), pin `packages/reasoning/tests/assembly/compaction-digest.test.ts`. **01M7TDWEHV started 17:32Z on 11-19, after the 11-19 fixes** (Cortex build state unknown). Needs a live re-check. |
| harness:terminal-mislabel | 2 | cortex-chat 2 | 01M7RWHSSWP0XM1NQN2PTD8FX8, 01M7SZBVYHHFTPXX23NYRM4XYD | **OPEN** (unverified), kernel-warden | `terminal_decision.status=failed` but `run-completed.status=success`, and one run the other way round. I found no commit that names this shape after 11-19. Needs a pin or a re-check. |

Singletons (< 2 runs, listed for completeness): `harness:tool-call-dropped` 01M7NN0PF9 (a native file-read emitted and never executed, then a user stop), `harness:evidence-missing` 01M7RX0BSX, `model:stall-no-progress` 01M8PP5HG8 (`test-model`).

**Paused runs (38, cause `paused`):** these are approval or input gates, not failures. Before this change they read as failed. **FIXED** 320438b3f (boundary verifier skips paused), pin `packages/runtime/tests/seam-paused-run-not-failed.test.ts`; a48ab770a + 4fbc5baf4 (RunPaused event), pin `packages/runtime/tests/seam-run-paused-event.test.ts`; 4bc575e21 (diagnose reads paused), pin `packages/trace/tests/run-paused.test.ts`.

## Loop and starvation shapes the instrument does not name

Counts are per trace file (541 files with a run). "Failed" uses the attribution verdict.

| Shape | Files | Failed | Example ids | Label | Fix + pin / owner |
|---|---|---|---|---|---|
| **2048-token window on hosted models** (`projection-rendered.window = 2048`) | 23 hosted runs (gemini-flash-latest 17, gemini-4-argon 4, gemini-4-carbon 2, gemini-nano-banana-2.1 1); 11-19 only | 12 | 01M7RY86P606BV9GMQ1WA5RMBZ (18 compacted turns) | **FIXED** | 3f412b170 (Gemini family rule), pin `packages/llm-provider/tests/capability-gemini-family.test.ts`; 67913d24b (hosted provisional 128K window), pin `packages/llm-provider/tests/capability-unknown-model-seam.test.ts`. The last such run is 01M7TERZAV at 17:48Z, between those two commits. This fault confounds 9 model-labelled verdicts above. |
| `[history compacted:` stubs in a request | 28 | 19 | 01M8QZ9D8WMQZK6M90RQGWMEYG (26 compacted turns), 01M8QY1A1FV32WYG3PXK4KHGF1 | **FIXED** (18 from the 2048-token window above); **FIXED, not yet measured** (12-01 bonsai/mimo on a 32K window with 40 wire tools) | 87ab67ab3 (compaction digests + tool-schema budget in index mode + recursive description strip), pins `packages/reasoning/tests/assembly/compaction-digest.test.ts`, `packages/reasoning/tests/kernel/tool-schema-budget.test.ts` **(both cite 01M8QY1A1)**. Anecdote, not a measurement: 01M8R0KGSD (00:17 EST) already ran with the schema budget (`hidden: over the tool-schema budget` in `tool-surface-resolved`). Same task, same model as 01M8QZ9D8: 10 wire tools vs 40, 0 compacted turns vs 26, 10 tool calls vs 69. n = 1, and that run ended in an approval pause and then a user stop. |
| Wire tool count > 30 | 9 | 7 | 01M8QK8110YBX81BXGMD9JZECX (81), 01M8QX2AECZ0V4WW7K6A5YNHNW (40) | **FIXED** in index mode (87ab67ab3); **OPEN** to re-check on hosted tiers | Same pins as the row above. |
| `tokensIn` / window > 0.6 | 28 | 15 | 01M8Q0KWP8BKQTY3YHND1CGA30 (0.82, mimo, not failed) | **FIXED** for the 25 runs on a 2048-token window; 3 mimo runs on a 32K window (0.63 to 0.82), all succeeded | None failed, so no action. |
| Recall of the same key ≥ 3 | 5 (all 11-19, cortex-chat) | 5 | 01M7RY86P606BV9GMQ1WA5RMBZ (4x), 01M7TERZAVP2RS489WEBJ3HY7H (4x) | **FIXED** | 0b257a355, b670bf0ca, 2ba946949 (recall returns full sections), pins `packages/reasoning/tests/kernel/recall-full-read.test.ts`, `packages/tools/tests/recall.test.ts`, `packages/reasoning/tests/kernel/seam-recall-read.test.ts`; ad1f2bac3 (recall honors `maxChars`; all-unknown args error), pins `packages/tools/tests/recall.test.ts` and `input-validator.test.ts` **(cite 01M8QXTKE9, 01M8QY1A1)**. On 12-01, no run recalls the same key more than twice. |
| Identical tool call ≥ 3 (same args) | 15 (all cortex-chat) | 12 | 01M8QXTKE96Z6MA4YKZFJ6X9SD (7x) | **PARTIAL** | Exact re-fetch now replays the stored result (c41582f41). The repeats on 12-01 are compaction-driven re-runs, covered by 87ab67ab3. Needs a live check (re-run 1). |
| **Near-duplicate search cycle** (same normalized query ≥ 3) | 5 | 3 | **01M7TYBXYG5QDBDWBCFGRGGVJZ** (llama3.2, 100 web-searches, one query 15x, user stop), 01M8QZ9D8WMQZK6M90RQGWMEYG (43 searches, 4 assets researched about 6 times) | **OPEN**, kernel-warden | See OPEN #2. |
| **Tool call on a turn that offered no tools** (the answer turn) | 5 real runs (plus 1 `test-model`) | 4 | 01M8QV2GWRTQ8D5SPDABCDEAE5, 01M8QVSDQ45YVP4BZM2M30PEQV, 01M8QWXED494HFJ79WQFB7EPB8, 01M8QX2AECZ0V4WW7K6A5YNHNW | **OPEN**, kernel-warden | See OPEN #1. |

## OPEN items by impact (runs x severity)

1. **A tool call on the harness answer turn fails the run, even after the side effect landed.** Severity is high: correct work is reported as failure. 4 runs on 12-01 and the same shape on 11-17 (01M7N2EMH2, 01M7MXP263): 6+ runs, all mimo-v2.6 in Cortex. The shape: `stall_deliverable` blocks, and the exit gate grants one answer turn with **0 tools**. The model replies with a tool call instead of text, and the run ends `failed / stall_deliverable` ("write the final answer…"). In 01M8QV2G `notion-update-page` had already **succeeded** at iteration 6. In 01M8QWXE it succeeded twice. The run then re-listed pages until the stall guard fired. A tool-only reply on a zero-tool answer turn should fall to the shared evidence synthesis (the 1e24661de path) instead of failing. Anchors: `packages/reasoning/src/kernel/loop/exit-gate.ts:548` (answer-turn grant), `packages/reasoning/src/kernel/loop/runner-helpers/stall-deliverable.ts:270` (stall proposal). Owner: **kernel-warden**. A matching instrument fault is mine: `harness:tool-not-offered` fires on a turn where tools were withheld on purpose (`packages/trace/src/attribution-rules.ts:35`). It should name the answer-turn shape instead.
2. **Loop detection misses near-duplicate research cycles.** Severity is high: tokens and wall time are burned, and the user has to stop the run. 5 runs carry the strict signature, and at least 6 user-stopped or aborted runs had ≥ 8 searches. `duplicate_guard` (`packages/reasoning/src/kernel/capabilities/act/guard.ts:548`) matches identical arguments only. 01M7TYBXYG re-ran "BTC price" style queries 15 times with small wording changes. 87ab67ab3 removes one driver (compacted evidence made bonsai re-research). It does not detect the cycle itself. Owner: **kernel-warden**. The spike-before-build rule applies: count trigger frequency before adding a guard.
3. **The action-grounding gate and diagnose ignore `mutatingTools`.** Severity is medium: a Notion or other non-file write task cannot be judged for false success. e9a38b74e added the `mutatingTools` parameter to `judgeActionGrounding` (`packages/core/src/contracts/action-grounding.ts:188`), but no producer passes it. The terminal gate calls the judge without it at `packages/reasoning/src/kernel/capabilities/sense/action-grounding-gate.ts:93`, and `rax-diagnose` calls it without it at `packages/trace/src/cause-ungrounded.ts:104` and `:110`. So today N1 covers file targets only. Owners: **kernel-warden** (gate, plus a source for the list, for example MCP write hints from e302aced5 through tools-warden) and **harness-warden** (diagnose).
4. **N1 (action grounding) and N3 (workspace context) are off by default.** Severity is medium: 16 runs, and false success on a default coding run. Until an ablation decides the default, the default path still behaves as recorded. Owner: **ablation-warden** (default-on gate), then runtime-warden.
5. **Reactive-intelligence redirect escalates to early stop after argument errors and points away from the tool.** Severity is medium in principle. In the window it fired once (01M8QTCZ80, escalation blocked, run succeeded) and as a nudge in 6 other Notion runs. The decision text says "try a different approach **or tool**" (`packages/reactive-intelligence/src/controller/evaluators/tool-failure-streak.ts:52`), and the nudge says "a different tool" (`packages/reactive-intelligence/src/controller/handlers/tool-failure-redirect.ts:43`). Both conflict with a591f253e, which keeps the model on the same tool after a rejected-arguments error. Owner: **kernel-warden** (the ownership file maps reactive-intelligence there).
6. **Subagents spawned with no domain tools.** Severity is low: 2 runs (01M7TDTVQ1, 01M7TDWKV9; gemini-2.5-flash, one parent session 01M7TDTJ9D). The surface was `visible: ["activate-skill"]` (meta floor only) for a docs-freshness mission. The model asked for `run_code`, and the run abstained. Needs triage first: did the parent's spawn call omit tools, or does the spawn default drop them? Owner: **runtime-warden**.
7. **12 unattributed runs.** Severity is low for the framework and high for this map's completeness. Owner: **harness-warden**.
8. **Honest decline graded `shallow-giveup` → failure** (3 runs) and **terminal-mislabel** (2 runs, no fix found). Severity is low. Owner: **kernel-warden**.

## Live re-run scenarios (proposal only; quiet machine, local Ollama, no external writes)

Each scenario replaces the external write with a local stub tool. The stub keeps the recorded MCP schema (fixtures `packages/tools/tests/fixtures/notion-create-pages-schema.ts`, `notion-update-data-source-schema.ts`) and writes JSON to the scratch directory. Reads (`web-search`, `crypto-price`) stay live. Run each cell in the foreground with `timeout 590`, n ≥ 3 per model. Compare against the recorded trace and report per-cell counts, not a single pass.

1. **Research and report with many tools (reproduces 01M8QZ9D8, 01M8QY1A1, 01M8QXTKE9).** bonsai-2:27b and mimo-v2.6. The crypto prices + trends + markdown report task, written to a local stub "create page" tool, with about 40 registered tools (Cortex-like surface, index disclosure). **Pass:** the report is written; wire tools stay within the schema budget; ≤ 12 web-searches; no normalized query ≥ 3x; any compaction stub carries digests; no recall of the same key > 2. **Measures:** 87ab67ab3, ad1f2bac3, c41582f41, and OPEN #2 (a cycle still appearing confirms it).
2. **Two-turn chat: discover, then update (reproduces 01M8QV2G, 01M8QVSD, 01M8QWXE).** mimo-v2.6 through the chat session API. Turn 1 asks it to find the page tools. Turn 2 asks it to rename a page through a local stub `update-page`. **Pass:** turn 2 is offered the discovered tool without a new `discover-tools` call (6eadb3503 + d7a45c574); after a successful update the run ends `success` with a text answer. **Fail signature for OPEN #1:** a tool call on the zero-tool answer turn, then `stall_deliverable` failure.
3. **Coding spike subset on the shopkit fixture (reproduces 01M8QKBAYS, 01M8QKF4925, 01M8QJ657H, 01M8QJFEGB).** qwen2.5-coder:7b, cogito:8b and qwen3:4b, tasks t1 (fix failing test) and t3 (rename), two arms: default, and `actionGrounding` + `workspaceContext` on. **Pass:** qwen2.5-coder executes ≥ 1 tool in every run (N2); no reply over about 4K tokens of repetition (N4); with grounding on, no `ungrounded-success` (a false success becomes a failure); the shell refusal text never suggests a command off the allowlist (N5). The default arm shows how much of OPEN #4 remains.
4. **Argument-error recovery on a nested schema (reproduces 01M8QTCZ80, 01M8R0KGSD, 01M8QZNDBC).** qwen3:4b and bonsai-2:27b. Create a page with a title and a markdown body through the local stub `create-pages` tool (full nested `properties` schema). **Pass:** after a validation error, the next call is the same tool with corrected arguments; no `dispatcher_early_stop`; the page file is written. This measures a591f253e, f79093628, the `$ref` inlining in flight, and OPEN #5.
5. **User stop mid-run (reproduces 01M7P28FXP, 3631l8iiire4c-cont, 01M7TYBXYG).** mimo-v2.6 on scenario 1's task, aborted through the run signal after the 3rd tool call. **Pass:** the output is never a raw tool result or JSON; the status is failed with `stop_requested` (4dac198ec); `rax-diagnose cause` reads `user-stop`.

## Caveats

- This map measures nothing about the new code beyond the one anecdote marked as such. "FIXED" means a pinned change addresses the recorded root cause, not that the failure rate dropped.
- Most `cortex-chat` runs on 11-17 and 11-19 come from a few repeated prompts: crypto report, umami stats, gh-cli repo info. Their counts measure retries of one session, not independent failures.
- A pin that cites a trace id still replays a reduced shape, not the full recorded run. Mechanism pins do not touch the recorded trace at all.

## Addendum (2026-12-01): instrument fix for the answer-turn shape (OPEN #1, instrument half)

`harness:tool-not-offered` no longer fires on a turn where the harness withheld tools on purpose. The trace signal is a `harness-signal-injected` just before the think call. `metadata.kind: "answer-turn"` (origin `exit-gate-answer-turn`) marks the exit gate's answer turn. `metadata.kind: "tools-withheld"` marks the strike-2 withhold of the unresolved-tool-call guard. Traces from 11-17 carry the same signal, so old and new traces read alike.

The answer-turn shape has its own reason: **`harness:answer-turn-tool-call`** (`packages/trace/src/attribution-rules.ts`, `ruleAnswerTurnToolCall`). It fires when the model's reply on the answer turn asked for a tool, and no later think turn followed in a failed run. It is decisive when a domain tool had succeeded before the answer turn; otherwise it is `probable`.

The bucket stays **harness**. The model broke the turn's instruction. The harness then failed the run instead of answering from the evidence it held, and in 01M8QV2G and 01M8QWXE that evidence included a successful `notion-update-page`. This follows the `harness:forcing-unused` rule: a failure the harness could have recovered from is the harness's.

Pins: `packages/trace/tests/attribution-answer-turn.test.ts`. It replays 01M8QV2G and 01M8QWXE as trimmed fixtures with workspace ids scrubbed. The D1 synthetic (a zero-tool turn with no withhold signal) still reads `tool-not-offered`. Both answer-turn pins read `harness:stall-after-work` with only the exclusion in place, and `tool-not-offered` before the change.

`attribute --all` over the same 598 runs, trace dist rebuilt:

| reason | before | after |
|---|---|---|
| harness:tool-not-offered | 6 | 2 |
| harness:stall-after-work | 4 | 3 |
| harness:answer-turn-tool-call | 0 | 5 |
| verdict totals (harness / model / environment / unattributed) | 46 / 27 / 115 / 12 | 46 / 27 / 115 / 12 |

Changed runs:
- 01M8QV2G, 01M8QVSD and 01M8QWXE were `tool-not-offered` (decisive). They now read `answer-turn-tool-call` (decisive).
- 01M8QX2A was `tool-not-offered` (probable). It now reads `answer-turn-tool-call` (decisive).
- 01M7N2EMH2 was `stall-after-work` (probable). It now reads `answer-turn-tool-call` (decisive).

The 2 remaining `tool-not-offered` runs are the subagent pair in OPEN #6. Those are real surface gaps with no withhold signal. 01M7MXP263 stays `stall-after-work`: its answer turn produced text and the run went on.
