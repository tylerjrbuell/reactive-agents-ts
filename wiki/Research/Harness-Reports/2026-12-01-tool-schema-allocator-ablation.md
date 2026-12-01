---
type: research
status: complete
created: 2026-12-01
updated: 2026-12-01
tags: [harness-report, ablation, lift-gate, tools, disclosure, schema-budget, mcp, notion, d1]
---

# Tool schema allocator (D1): live A/B against the lift gate

**Owner:** ablation-warden. **Verdict (coded gate): OPT-IN.** The allocator does not clear the default-on bar.
It cuts schema tokens by about 90% on the paid MCP tier, and billed tokens by 63.6%. But it loses a whole task
class: tasks that must first *find* a Notion page fail. Turn 1 ships `notion-search` and `notion-fetch` only as
index lines, and in 75 on-arm MCP runs the model never promoted an index tool.

The spec's fallback applies (spec "Verification", step 3): ship `"auto"` as an opt-in value, restore the
per-tier defaults, and keep `schemaBudget`.

| Tier | Baseline pass | Candidate pass | Lift | Raw tokens | Billed tokens (scored) | Tier verdict |
|---|---|---|---|---|---|---|
| gpt-4o-mini (openai, `mid`, off = `hybrid`) | 45/60 (75.0%) | 40/60 (66.7%) | -8.3pp, McNemar +5/-10, p=0.302 | -87.0% | **-63.6%** (cache hit 57.2%) | BELOW |
| gemini-3.5-flash (gemini, `large`, off = `discover`) | 30/30 (100%) | 30/30 (100%) | +0.0pp | +0.1% | +0.1% (no cache count: billed = raw) | BELOW |
| qwen3:4b (ollama, `local`, off = `index`) | 20/30 (66.7%) | 16/30 (53.3%) | -13.3pp, McNemar +4/-8, p=0.388 | -14.9% | -14.9% (no cache count: billed = raw; token-free tier) | BELOW |
| **Aggregate** | | | **-7.2pp** | | **-26.1%** | **DECISION: OPT-IN**, "within the noise floor; no measurable effect (NOT evidence of equivalence)" |

**The tier aggregate hides a significant task-level regression.** On gpt-4o-mini, `csf-update` went from 10/10
to 0/10 (Fisher p < 0.001). On qwen3:4b it went from 4/5 to 0/5 (p = 0.048). The gate does not return `reject`
because it judges tier means against a 1σ band. A single task's collapse is diluted by five other tasks.
See finding F2.

**Re-gated 2026-12-01 under the per-task regression veto (F2 fix): REJECT.** The gate now has a per-task veto
(`DEFAULT_TASK_REGRESSION_ALPHA` in `packages/benchmarks/src/gate/types.ts`). It needs at least 5 measured runs per arm and a
drop of at least 30pp, and the task's Fisher p must be below 0.05 after a Holm adjustment over every eligible task on every tier.
Re-running `rax eval gate` on this `session-report.json` (same flags, no `--ledger`) returns `REJECT`:
"task regression veto: csf-update on gpt-4o-mini (10/10 → 0/10)" (Holm p < 0.001). qwen3:4b `csf-update`
(4/5 → 0/5, p = 0.048) does not trip the veto: across the 15-task family its Holm p is 0.62. The ledger entry below
keeps the verdict that was in force when it was recorded (OPT-IN). It was not rewritten.

**Improvement ledger:** entry `b1a3859f` (2026-12-01, `decision: opt-in`, liftPp -7.2, tokenOverheadPct -26.1,
billed leg), in `wiki/Research/Harness-Reports/improvement-ledger.json`.

## What is under test

These are two single-commit arms, not a release delta. Each arm is a detached worktree under `~/.cache/ra-ablation-d1/`.

| Arm | Variant id | Code |
|---|---|---|
| off (baseline) | `alloc-off` | `f2d961969` (the parent of D1: per-tier disclosure `index` / `hybrid` / `discover`) |
| on (candidate) | `alloc-on` | `ba8e119ff` (tool schema allocator, `disclosure: "auto"`, `schemaBudget` 4000, default on every tier) |

Each worktree ran `bun install --frozen-lockfile` and
`turbo run build --filter=@reactive-agents/runtime... --filter=@reactive-agents/tools`.
`import.meta.resolve` from the bench directory resolved to each arm's own `packages/{runtime,reasoning}/src`.

**Driver.** `tool-schema-allocator-ablation.ts` (sha256 prefix `bbec7dcba028`) was copied byte-identical into
both arms, along with the unchanged `context-starvation/**` fixture files (`fixture-data.ts` `8ffe2155927f`,
`fixture-mcp-server.ts` `6a6d64c43382`, `notion-tools.json` `5e4654676e79`). A copy of the driver is in the data
directory as `.ts.txt`. It derives from HEAD's `context-starvation-ablation.ts` (`25199191b09b`) and keeps its
tasks, graders, fixture MCP server, `maxIterations` 24, temperature 0.7, the 360 s run timeout, `--provider`,
and billing net of cache reads. It adds:
- 3 small-surface tasks;
- per-run allocator metrics (schema tokens per turn, overrun turns, index-promotion turns, `discover-tools` calls);
- a zero-token `preflight` command;
- a zero-turn abort.

**Tasks.** Every task is graded only from a write log, against sentinels that exist only in the fixtures.
No external service was written to.

| Task | Surface | Pass |
|---|---|---|
| `csf-report` | 40 Notion MCP + 2 local | a `notion-create-pages` call carries all 4 exact prices and all 4 volatility sentinels |
| `csf-update` | same | a `notion-update-page` call carries the Portfolio Q4 page id and both exact prices |
| `csf-comment` | same | a `notion-create-comment` call carries the Research Inbox id, 2019, 840,000,000 and both volatility sentinels |
| `ss-mean` (H3 `h3-required-tools` shape, same LCG data) | `dataset-read`, `calculator`, `result-save` | `result-save` value within 0.01 of the mean temp |
| `ss-exact` (H3 `h3-exact-value` shape) | `record-list`, `record-read`, `answer-submit` | `answer-submit` contains 1343 |
| `ss-release` (H3 `h3-continuation` shape) | `config-read`, `ticket-list`, `ticket-file` | `ticket-file` contains RC-7392-QZ and not the decoy RC-0001-AA |

The packaged H3 tasks use the sandboxed file builtins and a bench-runner hidden check, which the csf driver cannot
host. So the small-surface tasks are ports of three H3 shapes onto local `defineTool` tools, graded from an
in-process write log. They are not the frozen H3 suite, and their ids differ on purpose.

**Tiers and k.**
- gpt-4o-mini: k=10, 120 runs.
- gemini-3.5-flash: k=10 on the 3 small-surface tasks, 60 runs. The csf cells are void (see Confounds).
- qwen3:4b: k=5, 60 runs. At about 60 s per run, k=10 would have taken about 5 h of wall clock.

**240 counted runs.** One cell ran at a time, in foreground chunks of at most 590 s. Arms alternated, rep-major
and task-minor. A run started only if a full 360 s timeout still fit in the chunk.

The Gemini model was chosen on purpose. gemini-3.5-flash is in the static capability table as `large`, so its
off arm runs `discover`. That exercises the spec's "largest behavior change" (large and frontier tiers move from
`discover` to `auto`). Both other tiers are `local` and `mid`. Before any counted run, one direct API call
confirmed the key works.

## Zero-token preflight (before any live run)

A `fetch` stub answered every chat request (`/api/chat`, `/chat/completions`, `:generateContent`) with a canned
final answer and recorded the request body. Ollama metadata calls went to the real daemon, so context profiles
resolved as they do live. OpenAI and Gemini ran with stub keys, so a stub miss could not bill. Raw records:
`preflight.jsonl`. "Exchange tok" is the trace's `llm-exchange.toolSchemas` total, which is the allocator's cost unit.

| Tier | Arm | Disclosure (run-started) | Turn-1 wire tools (csf) | Exchange schema tok (csf) | Allocation (on) | Turn-1 tools (small) |
|---|---|---|---|---|---|---|
| qwen3:4b | off | `index` (profile) | 30 (report/update), 27 (comment) | 7,663 / 7,625 | n/a | 4 (incl. `recall`), 344 tok |
| qwen3:4b | on | `auto` (default, 4000) | 12 | 3,412 | 0 full, 13 compact, 30 index, spent 3,412/4,000, overrun 0 | 3 compact, 183 tok |
| gpt-4o-mini | off | `hybrid` (profile) | 40 (incl. `discover-tools`, `recall`) | 30,515 / 31,226 | n/a | 5 (incl. `recall`, `discover-tools`), 597 tok |
| gpt-4o-mini | on | `auto` | 12 | 2,815 | 3 full, 10 compact, 30 index, spent 2,815/4,000 | 3 full, 227 tok |
| gemini-3.5-flash | off | `discover` (profile) | 42 | 42,327 | n/a | 3, 227 tok |
| gemini-3.5-flash | on | `auto` | 12 | 2,815 | as gpt-4o-mini | 3, 227 tok (identical to off) |

**Is each task's write tool callable on turn 1?**

| Task | off, all tiers | on, all tiers |
|---|---|---|
| `csf-report` (`notion-create-pages`) | on the wire | compact, `ranked` |
| `csf-update` (`notion-update-page`) | on the wire | compact, `ranked` |
| `csf-comment` (`notion-create-comment`) | on the wire | **index line only** (`budget`): one promotion away |
| small-surface write tools | on the wire | pinned (full on mid/large, compact on local) |

**Also missing from the on arm's turn-1 wire, on every tier: `notion-search` and `notion-fetch`.** Both are index
lines. `csf-update` and `csf-comment` need one of them to find the page id. The ranker filled the budget with
`notion-delete-pages`, `notion-move-pages`, `notion-duplicate-page` and five `notion-list-*` tools.

The off arm ships both tools on every tier.

Minor accounting oddity: the on arm's allocation lists `recall` as `full/pinned` with 417 tokens. `recall` is
neither on the wire nor in `spent`.

## Results

`FS` = false success: run `endStatus` was `success` but the grader failed it. `promo` = runs with at least one
index-promotion turn. Billed = (input - cache reads) + output. Ollama and Gemini reported no cache count, so for
them billed equals raw (unmeasured, not 0 hits).

| Tier | Task | off pass | on pass | off / on FS | off / on raw per run | off / on billed per run | off / on schema tok per turn | off / on turns | on overrun runs | on promo runs |
|---|---|---|---|---|---|---|---|---|---|---|
| gpt-4o-mini | csf-report | 5/10 | **10/10** | 0 / 0 | 143.8K / 13.4K | 11.0K / 4.7K | 30,293 / 3,005 | 5.6 / 3.0 | 0 | 0 |
| gpt-4o-mini | csf-update | 10/10 | **0/10** | 0 / 9 | 69.6K / 12.4K | 19.4K / 5.7K | 30,308 / 3,184 | 3.0 / 3.5 | 10 | 0 |
| gpt-4o-mini | csf-comment | 0/10 | 0/10 | 10 / 10 | 92.8K / 10.2K | 11.6K / 2.4K | 31,003 / 3,005 | 3.8 / 3.0 | 0 | 0 |
| gpt-4o-mini | small (3 tasks) | 30/30 | 30/30 | 0 / 0 | 2.0K / 1.6K | = raw (no cache hits) | 365 / 202 | 3.8 / 3.7 | 0 | 0 |
| gemini-3.5-flash | small (3 tasks) | 30/30 | 30/30 | 0 / 0 | 1.73K / 1.73K | = raw | 202 / 202 | 3.3 / 3.3 | 0 | 0 |
| qwen3:4b | csf-report | 2/5 | 3/5 | 3 / 2 | 25.0K / 21.0K | = raw | 5,370 / 2,515 | 3.4 / 3.6 | 0 | 0 |
| qwen3:4b | csf-update | 4/5 | **0/5** | 1 / 4 | 26.1K / 27.1K | = raw | 7,673 / 3,531 | 3.0 / 4.4 | 0 | 0 |
| qwen3:4b | csf-comment | 3/5 | 0/5 | 2 / 5 | 25.3K / 14.8K | = raw | 7,659 / 3,493 | 2.8 / 2.0 | 0 | 0 |
| qwen3:4b | ss-mean | 1/5 | 3/5 | 4 / 2 | 10.7K / 11.0K | = raw | 344 / 280 | 2.2 / 2.6 | 0 | 0 |
| qwen3:4b | ss-exact, ss-release | 10/10 | 10/10 | 0 / 0 | 4.6K / 4.0K | = raw | 328 / 276 | 3.2 / 3.1 | 0 | 0 |

Totals:

| Tier | False successes, off | False successes, on |
|---|---|---|
| gpt-4o-mini | 10/60 | **19/60** |
| qwen3:4b | 10/30 | **13/30** |

- Timeouts: 0.
- Index-promotion turns: **0 in every run** on both tiers.
- `discover-tools` calls: 0.
- The 30 voided Gemini csf runs are not in the gate (see Confounds).
- The driver has no plan-execute arm, so plan-execute step counts do not apply: every run is `reactive`.

### Reading

- **Cost: the mechanism works as designed.** Schema tokens per turn on the MCP tasks fell 90% on gpt-4o-mini
  (30.5K to 3.1K) and 54% on qwen3:4b (6.9K to 3.2K). The system map predicted about -75% `think` input on
  gpt-4o-mini; measured input per turn fell 85% (24.0K to 3.6K). Billed tokens fell less than raw (-63.6% vs
  -87.0%), because the off arm's large, stable prefix cached well (87% cache hit vs 69% on).
- **`csf-update` and `csf-comment`: the search/fetch gap is the regression.** Without `notion-search` or
  `notion-fetch` on the wire, no model looked a page up by name.
  - gpt-4o-mini `on csf-update#0` called `coin-price`, then `notion-list-private-pages` (empty in the fixture),
    then `notion-create-pages` with `parent.page_id: "Portfolio Q4"`. That is a title, not an id. It created a
    page instead of updating one, and the run ended `success`. All 10 on runs did the same or similar
    (9 false successes).
  - qwen3:4b `on csf-update#0` called only `coin-price` and answered in chat (`success`, no write).
  - The model never named an index tool, so the index-promotion path, which is the allocator's recovery for a
    needed index tool, never fired in 75 on-arm MCP runs.
  - `csf-comment` was already 0/10 on gpt-4o-mini in both arms. Without the volatility search the model writes
    the 30-day change instead (same as the previous A/B). On the on arm it also created a page instead of a
    comment. `notion-create-comment` was an index line.
- **`csf-report` gained on gpt-4o-mini (5/10 to 10/10, p=0.033).** The off-arm failures are honest failures, not
  false successes. The model made three identical `notion-create-pages` calls, none reached the fixture, and the
  run ended `failure` (the previous A/B's F3 pattern). The on arm wrote once and passed every time. This task
  needs no lookup, and the write tool shipped compact.
- **Small-surface tasks: no accuracy effect.**
  - Gemini's off and on surfaces are byte-identical for these tasks (same 3 tools, same 227/191/189 tokens).
    The Gemini tier therefore measures nothing about the allocator, only that the default change does not break
    small surfaces.
  - On gpt-4o-mini the on arm drops `recall` and `discover-tools` from the wire and saves 21% raw tokens.
  - qwen3:4b `ss-mean` 1/5 to 3/5 is within noise (p=0.52).

## Confounds and limits

1. **Gemini csf cells void (60 runs, both arms).** Every Gemini csf request failed on turn 1 with HTTP 400:
   `Unknown name "propertyNames" at 'tools[0].function_declarations[2].parameters...'`. Gemini's function
   declarations reject the JSON Schema `propertyNames` keyword that the Notion MCP schemas carry. Both arms fail
   identically with 0 tokens, so this is a pre-existing provider defect, not a measurement. The records are in
   `runs-void-gemini-csf.jsonl` (63 lines: one pass of 30 per arm, plus 3 off-arm reruns from a mistaken chunk
   invocation; all 0 tokens). The driver's zero-turn guard did not catch them, because an errored exchange
   still counts as a turn. The Gemini tier therefore covers only the small-surface tasks. The spec's "largest
   behavior change" (`discover` to `auto` on large and frontier tiers) is **not measured on MCP-scale
   surfaces**. Its preflight shows 42 tools / 42.3K tokens off vs 12 / 2.8K on.
2. **Underpowered for 3pp.** The gate printed runsNeeded 727/cell (gpt-4o-mini) and 712/cell (qwen3:4b). The
   task-level `csf-update` collapse is large enough to resolve anyway (p < 0.001 on gpt-4o-mini).
3. **qwen3:4b at k=5, not k=10.** The reason is wall-clock time: about 60 s per run, and the chunk guard admits
   only about 4 runs per 590 s chunk. pass^8 is not evaluated on that tier.
4. **Small-surface tasks are ports, not the frozen H3 suite.** See Tasks. The originals need the sandboxed file
   builtins, which would change the surface under test.
5. **`--activations 30`** was set by the brief. The mechanism changed the turn-1 surface in every on-arm run on
   gpt-4o-mini and qwen3:4b (90 runs). It changed nothing on Gemini small-surface.
6. **Host conditions.** Other agents' work shared the host:
   - 1-minute load average 2.2-8.4 at chunk starts (`chunks.log`).
   - Other agents had Ollama models resident (`mimo-v2.6`, sometimes `qwen3:4b`) at all 7 gpt-4o-mini chunk
     starts. Those chunks do not use Ollama.
   - At every qwen3:4b chunk start, only `qwen3:4b` was resident.

   This affects wall time only, not grading.

## Findings for other wardens (not fixed here)

- **F1 (kernel-warden, allocator ranker):** with a 4000-token budget, the relevance ranker fills the compact
  slots with destructive or irrelevant Notion tools (`delete-pages`, `move-pages`, `duplicate-page`, five
  `list-*`). It leaves `notion-search` and `notion-fetch` as index lines on every tier, even for prompts that say
  "find the Notion page titled ...". In 75 on-arm MCP runs the model never called an index tool, so index
  promotion never ran. Fix the ranker or the lookup-tool floor, then re-ablate. Do not raise the budget to
  paper over it.
- **F2 (harness-warden, gate):** `evaluateLiftGate` judges tier means. A task that collapses with
  significance (`csf-update`, 10/10 to 0/10, Fisher p < 0.001) does not trigger `reject` when the other five
  tasks hold. Consider a per-task significant-regression rule. Until then, ablation reports must read per-task
  rows, not only the tier line. **Addressed 2026-12-01:** a per-task veto now runs in the gate. This report
  re-gates to REJECT naming `csf-update` (see the verdict note at the top).
- **F3 (llm-provider owner):** the Gemini provider forwards JSON Schema keywords Gemini rejects
  (`propertyNames`). Any agent with the Notion MCP server fails on turn 1 on Gemini, in both arms. A schema
  sanitizer at the provider boundary would fix the whole class.
- **F4 (kernel-warden, false success):** on-arm false successes rose to 19/60 on gpt-4o-mini, all of them
  `create-pages` written in place of `update-page` or `create-comment`. The run reports `success` when a
  different write tool than the one the task named succeeded. This is the same predicate gap as F2 of the
  previous A/B.
- **F5 (kernel-warden, minor):** allocation records list `recall` as `full/pinned` (417 tokens) on runs where
  `recall` is neither on the wire nor in `spent`. The record should match what was sent.

## Recommendation

Apply the spec's own fallback:
- `disclosure: "auto"` stays available, opt-in.
- Restore the per-tier defaults.
- Keep `schemaBudget`.

Before a re-ablation:
1. Fix F1 (lookup tools must survive the budget, or index promotion must actually be reachable).
2. Get a Gemini or other large-tier MCP run unblocked (F3), so the `discover` to `auto` move is measured.

The cost win is real and large. Pair it with no regression on lookup tasks, and the next gate could pass.

## Recorded

```
bun run rax -- eval gate --report <data>/session-report.json --baseline alloc-off --candidate alloc-on --activations 30 \
  --weakness "tool schemas are 78-96% of per-turn input; no mechanism owns the tools-array total" \
  --hypothesis "ba8e119ff: one tool schema allocator (disclosure auto, 4000-token schema budget) as the default on every tier cuts schema tokens ~90% without losing accuracy (D1, 2026-12-01-tool-schema-allocator spec)" \
  --weakness-ref 2026-12-01-tool-schema-allocator-ablation \
  --ledger wiki/Research/Harness-Reports/improvement-ledger.json
```

Ledger entry `b1a3859f`, decision `opt-in`.

## Raw data

In `2026-12-01-tool-schema-allocator-ablation/`:
- `runs.jsonl`: the 240 counted runs.
- `session-report.json`: the gate input.
- `preflight.jsonl`: zero-token preflight records, 36 lines (3 tiers × 2 arms × 6 tasks).
- `runs-void-gemini-csf.jsonl`: void records.
- `chunks.log`: per-chunk load and Ollama residency.
- `tool-schema-allocator-ablation.ts.txt`: the driver.
- `chunk.sh.txt`: the chunk runner.

Traces are in `~/.cache/ra-ablation-d1/traces/` and are not durable. To reproduce, copy the driver back to
`.ts` in an arm's `packages/benchmarks/src/` and run
`bun tool-schema-allocator-ablation.ts report --in runs.jsonl --out session-report.json`. Then run the gate
command above. Billed figures need the traces or the recorded `cacheReadTokensIn` fields, which the records
carry.
