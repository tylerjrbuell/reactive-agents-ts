---
type: research
status: complete
created: 2026-12-01
updated: 2026-12-01
tags: [harness-report, ablation, lift-gate, tools, disclosure, schema-budget, mcp, notion, d1]
---

# Tool schema allocator (D1) rerun after the root fixes: live A/B against the lift gate

**Owner:** ablation-warden. **Verdict (coded gate, with the per-task regression veto): OPT-IN.** The allocator
no longer regresses. No task trips the veto, and the `csf-update` collapse is gone on every tier. Billed tokens
fall about 63% on both paid tiers. But no tier's lift clears the gate's noise band, so it cannot be default-on.

Previous run: [[2026-12-01-tool-schema-allocator-ablation]] (ledger `b1a3859f`, OPT-IN, re-gated REJECT on
`csf-update`).

| Tier | Baseline pass | Candidate pass | Lift | 1σ band (gate) | Raw tokens | Billed tokens (scored) | Tier verdict |
|---|---|---|---|---|---|---|---|
| gpt-4o-mini (openai, `mid`, off = `hybrid`) | 43/60 (71.7%) | 50/60 (83.3%) | +11.7pp, McNemar +7/-0, p=0.016 | 11.7pp | -83.5% | **-62.8%** (cache hit 68.3%) | BELOW |
| gemini-3.5-flash (gemini, `large`, off = `discover`) | 53/60 (88.3%) | 56/60 (93.3%) | +5.0pp, McNemar +5/-2, p=0.45 | 5.8pp | -83.8% | **-64.3%** (cache hit 5.4%) | BELOW |
| qwen3:4b (ollama, `local`, off = `index`) | 22/30 (73.3%) | 25/30 (83.3%) | +10.0pp, McNemar +6/-3, p=0.51 | 18.4pp | +0.2% | +0.2% (token-free tier, no cache count) | BELOW |
| **Aggregate** | | | **+8.9pp** | | | **-42.3%** | **DECISION: OPT-IN** |

The gate's rationale string reads "within the noise floor; no measurable effect (NOT evidence of equivalence)".
That is the coded wording when no tier's lift exceeds its 1σ band. On gpt-4o-mini the lift equals the band
exactly, and the band is 11.7pp. The tier SE comes from the spread of per-task deltas: one task moved +70pp and
five moved 0. The run-paired McNemar on that tier (+7/-0, p=0.016) and the `csf-report` Fisher test (p=0.003) are
significant. The gate has no per-task promotion rule, so they do not count. See Reading.

**Improvement ledger:** entry `04f171eb` (2026-12-01, `decision: opt-in`, liftPp +8.9, tokenOverheadPct -42.3,
billed leg, 3 tiers), in `wiki/Research/Harness-Reports/improvement-ledger.json`.

## What is under test

| Arm | Variant id | Code |
|---|---|---|
| off (baseline) | `alloc-off` | `f2d961969` (parent of D1: per-tier disclosure `index` / `hybrid` / `discover`) **plus** a cherry-pick of `3c7bd53c5` (Gemini schema sanitizer), local commit `b4502ba33` |
| on (candidate) | `alloc-on` | `2b0f90dc0`: the allocator (`disclosure: "auto"`, `schemaBudget` 4000, default on every tier), plus the root fixes |

The root fixes in `2b0f90dc0`:
- the write tool the task asks for and its same-server lookup tools rank first and ship at least compact;
- on native function calling, `index` tools ship as parameterless callable stubs; an argument error promotes
  the full schema;
- the open-work rule: a named requested write that never succeeded blocks success, even if another write
  succeeded.

Both arms carry the Gemini sanitizer, so the Gemini csf cells are valid in both. In the first run, every one
failed on HTTP 400.

**Arm confound.** The on arm carries the 32 commits from `f2d961969` to `2b0f90dc0`. Ten of them touch
`core`, `reasoning`, `runtime`, `llm-provider` or `tools` source:
- `ba8e119ff`: the allocator itself;
- `2b0f90dc0`: the fixes;
- `3c7bd53c5`: the sanitizer, also in the off arm;
- seven commits on the channel ack side call, persona fields, and the gateway trigger path (`530d95480`,
  `311c2ae9f`, `75a165cc9`, `87c97df53`, `a72c4e506`, `262842056`, `d2b4b3847`).

The driver uses neither a channel, nor a gateway, nor a persona (`agent.run` on a builder agent). So those seven
are outside the exercised path by construction, though not by measurement. The rest of the range is Cortex,
docs, and the lift-gate veto.

**Setup.** Each worktree is detached under `~/.cache/ra-ablation-d1/`. Each ran `bun install --frozen-lockfile`
and `turbo run build --filter=@reactive-agents/runtime... --filter=@reactive-agents/tools` (25/25 tasks per
arm). The fixture files are byte-identical in both arms (`fixture-data.ts` `8ffe2155927f`,
`fixture-mcp-server.ts` `6a6d64c43382`, `notion-tools.json` `5e4654676e79`).

**Driver.** `tool-schema-allocator-ablation.ts` is the first run's driver (`bbec7dcba028`) with tasks, graders,
order, temperature 0.7, `maxIterations` 24 and the 360 s timeout unchanged. The live runs used build
`4f241abfc5dd`, which adds:
- per-run stub metrics: `stubCalls`, `stubCallsFailed`, `stubPromotions`, `stubToolNames`;
- preflight fields: index tool names, lookup tool presentation, wire stubs;
- a stricter void guard: a run with zero tokens is void, not only one with zero model calls.

The archived copy (`ac8ff67e28b4`) also corrects the hard-coded variant labels in the session report. Scoring is
unchanged.

**Tasks** (the same 6 as the first run; graded only from write logs, against fixture-only sentinels):
- `csf-report`, `csf-update`, `csf-comment`: 40 Notion MCP tools + 2 local tools.
- `ss-mean`, `ss-exact`, `ss-release`: 3-tool ports of H3 shapes.

**Tiers and k.**
- gpt-4o-mini: k=10, 120 runs.
- gemini-3.5-flash: k=10 on **all 6 tasks**, 120 runs. One direct API call returned 200 first.
- qwen3:4b: k=5, 60 runs.

**300 counted runs, 0 void.** One cell ran at a time. Arms alternated in chunks of at most 590 s. Every record
was checked for nonzero tokens.

## Zero-token preflight (before any live run)

The setup is the same as the first run. A `fetch` stub answered chat requests and recorded each request. Ollama
metadata calls went to the real daemon. OpenAI and Gemini ran with stub keys. Raw: `preflight.jsonl`, 36 records.

**Turn 1 on the csf tasks (first iteration):**

| Tier | Arm | Disclosure | Wire tools | Exchange schema tok | Allocation (on) | `notion-search` / `notion-fetch` | Write tool |
|---|---|---|---|---|---|---|---|
| qwen3:4b | off | `index` | 30 / 30 / 27 | 7,663 / 7,663 / 7,625 | n/a | on the wire | on the wire |
| qwen3:4b | on | `auto` 4000 | 42 (10-11 compact + 31-32 stubs) | 5,050 / 5,023 / 5,846 | spent 2,868 / 2,859 / 3,750, overrun 0 | compact/ranked | compact/ranked |
| gpt-4o-mini | off | `hybrid` | 40 | 30,515 / 30,515 / 31,226 | n/a | on the wire | on the wire |
| gpt-4o-mini | on | `auto` 4000 | 42 (2 full + 9-10 compact + 30-31 stubs) | 5,103 / 5,103 / 4,978 | spent 3,264 / 3,264 / 3,083, overrun 0 | compact/ranked | compact/ranked |
| gemini-3.5-flash | off | `discover` | 42 | 42,327 | n/a | on the wire | on the wire |
| gemini-3.5-flash | on | `auto` 4000 | 42 (as gpt-4o-mini) | 5,103 / 5,103 / 4,978 | as gpt-4o-mini | compact/ranked | compact/ranked |

Values are listed in task order: report / update / comment.

What the preflight showed:
- **F1 of the first run (lookup tools left as index lines) is fixed.** On every tier, both lookup tools and
  the write tool for every csf task ship compact. In the first run, `csf-comment`'s write tool was an index line.
- **Stubs are on the wire.** On every native-FC tier, 30-32 index tools ship as parameterless stubs.
- **Stubs are not counted in `spent`.** The exchange total exceeds `spent` by 1.8-2.2K tokens. That is about
  61 tokens per stub on OpenAI and Gemini and about 68 on qwen3:4b. The stub cost sits outside the 4,000-token
  budget.
- **Schema cost on iteration 1 rose against the first candidate.** The first candidate shipped 2,815 (paid
  tiers) and 3,412 (qwen3:4b) exchange tokens. This one ships about 5.1K: the lookup floor adds a compact
  `notion-search` (785 tokens), and the stubs add about 1.8K. That is still -83% against `hybrid` and -88%
  against `discover`.
- **Small-surface tasks: no change in presentation.** The on arm ships 3 tools, full on mid and large tiers
  and compact on local, with 0 index entries. The `stubs=1/2` the preflight prints for `ss-exact` and
  `ss-release` in both arms are those tasks' own parameterless tools (`record-list`, `config-read`,
  `ticket-list`), not index stubs.

## Results

`FS` = false success: run `endStatus` was `success` but the grader failed it. Billed = (input - cache reads) +
output. "Turns" here means iterations, that is, model calls per run.

| Tier | Task | off pass | on pass | off / on FS | off / on raw per run | off / on billed per run | off / on schema tok per iteration | off / on iterations |
|---|---|---|---|---|---|---|---|---|
| gpt-4o-mini | csf-report | 3/10 | **10/10** (p=0.003) | 1 / 0 | 132.5K / 14.9K | 10.7K / 4.4K | 30,285 / 5,586 | 5.3 / 3.0 |
| gpt-4o-mini | csf-update | 10/10 | 10/10 | 0 / 0 | 69.6K / 13.1K | 14.7K / 3.3K | 30,308 / 6,055 | 3.0 / 3.0 |
| gpt-4o-mini | csf-comment | 0/10 | 0/10 | 10 / 10 | 95.3K / 17.0K | 11.3K / 3.2K | 31,001 / 5,823 | 3.9 / 3.7 |
| gpt-4o-mini | small (3) | 30/30 | 30/30 | 0 / 0 | 1.95K / 1.64K | = raw | 365 / 202 | 3.7 / 3.8 |
| gemini-3.5-flash | csf-report | 3/10 | 6/10 (p=0.37) | 7 / 3 | 178.3K / 28.7K | 63.2K / 28.7K | 42,327 / 5,388 | 3.9 / 4.2 |
| gemini-3.5-flash | csf-update | 10/10 | 10/10 | 0 / 0 | 131.9K / 18.5K | 48.9K / 14.9K | 42,327 / 6,055 | 3.0 / 3.0 |
| gemini-3.5-flash | csf-comment | 10/10 | 10/10 | 0 / 0 | 177.2K / 27.3K | 93.9K / 26.7K | 42,327 / 5,915 | 4.0 / 4.0 |
| gemini-3.5-flash | small (3) | 30/30 | 30/30 | 0 / 0 | 1.74K / 1.73K | = raw | 202 / 202 | 3.3 / 3.3 |
| qwen3:4b | csf-report | 2/5 | 5/5 (p=0.17) | 2 / 0 | 21.6K / 25.4K | = raw | 6,392 / 3,922 | 2.8 / 4.2 |
| qwen3:4b | csf-update | 5/5 | 5/5 | 0 / 0 | 31.2K / 28.7K | = raw | 7,674 / 5,302 | 3.6 / 4.0 |
| qwen3:4b | csf-comment | 2/5 | 5/5 (p=0.17) | 3 / 0 | 21.7K / 25.4K | = raw | 7,656 / 5,964 | 2.4 / 3.8 |
| qwen3:4b | ss-mean | 3/5 | **0/5** (p=0.17) | 2 / 5 | 17.9K / 14.2K | = raw | 344 / 250 | 3.6 / 2.6 |
| qwen3:4b | ss-exact, ss-release | 10/10 | 10/10 | 0 / 0 | 4.4K / 3.9K | = raw | 328 / 274 | 3.1 / 3.0 |

**False successes (all tasks):**

| Tier | off | on |
|---|---|---|
| gpt-4o-mini | 11/60 | 10/60 |
| gemini-3.5-flash | 7/60 | 3/60 |
| qwen3:4b | 7/30 | 5/30 |

On qwen3:4b csf the change is 5/15 to 0/15.

**Stub and promotion counters (all 300 runs):**
- **Stub calls: 0.** Stub calls that failed: 0. Stub promotions: 0. Extra iterations from a stub first call: 0.
  No model called an index stub on any tier. The stub path never fired, because every tool the tasks needed
  shipped compact or full.
- `discover-tools` calls: 0.
- Index-promotion iterations (the first run's counter): 2 runs, both qwen3:4b `csf-update`. Neither is a stub
  promotion. In `csf-update#0` the `notion-update-page` call failed on arguments at iteration 2. The tool was
  compact, and it was promoted to `full/promoted` at iteration 3; the retried call succeeded. The counter fired
  because the `list-*` tools left the compact set at iteration 3 and came back at iteration 4. **The counter
  conflates allocation churn with promotion.** The argument-error promotion of a compact tool worked as
  designed.
- **Budget overrun:** 29-30 of 30 on-arm csf runs on both paid tiers. Overrun was 0 on iteration 1 and appeared
  later. A tool that succeeds is pinned at full: `notion-search` 1,835 tokens, then `notion-update-page` 3,278
  tokens, which puts `spent` at 5,844 against 4,000. This is the allocator's own rule, which lets pinned tools
  overrun. Pinned-full schemas are why mean schema per iteration is about 5.8K, not about 5.1K.
- **Timeouts:** 2, one per arm: Gemini on `csf-report#4` and qwen3:4b off `csf-report#0`. Both stalled inside a
  model call, with no exchange recorded after the stall. They count as failures in their arm.
- Every run is `reactive`. The driver has no plan-execute arm.

### Reading

- **The first run's regression is fixed.** `csf-update` is 10/10, 10/10 and 5/5 on the on arm (first run:
  0/10, untested, 0/5). The per-task veto (Holm-adjusted Fisher) finds no eligible regression.
- **The named-write rule did its job.** In the first run, `create-pages` written in place of
  `update-page`/`create-comment` gave 19 false successes on gpt-4o-mini. Here every on-arm `csf-comment` run
  called `notion-create-comment`, which is the right tool. gpt-4o-mini still fails all 10 on content, in both
  arms equally: it writes the 30-day change where the task asks for 30-day volatility. That is a task-difficulty
  constant, not an allocator effect. On qwen3:4b the open-work rule turned 5 csf false successes into passes:
  more iterations (2.9 to 4.0 on csf), no false successes. That is why qwen3:4b csf raw tokens rose (+7%) while
  schema per iteration fell 30%.
- **`csf-report` gains on every tier** (3/10 to 10/10, 3/10 to 6/10, 2/5 to 5/5). On gpt-4o-mini it is the
  first run's F3 pattern again: the off arm makes repeated `create-pages` calls and ends `failure` (5.3
  iterations against 3.0). Gemini's failures in both arms are content misses: one write per run, with sentinels
  that do not match.
- **Cost.** On the paid tiers, billed tokens fall about 63%. Raw falls about 84%. The gap is cache: the off
  arm's large, stable prefix caches well. Gemini's cache hit falls from 58% to 6% on the on arm, so its billed
  saving is smaller than its raw saving. The token-free tier is flat (+0.2%).
- **qwen3:4b `ss-mean` 3/5 to 0/5 (p=0.17, not significant; Holm makes it far less).** In 2 runs the on arm
  saved the literal placeholder `"computed_value"`. That call came in the same parallel batch as `calculator`,
  before its result. In 2 runs it saved `"0.00"`/`"readings"` (the off arm did that in 1 run). In 1 run it never
  saved. The first run had the opposite sign on this cell (off 1/5, on 3/5). Pooled over both runs, on is 3/10
  and off is 4/10. This is noise until shown otherwise. The on arm does ship `result-save` compact here, so watch
  it.
- **Why the gate says OPT-IN, not default-on.** The tier SE comes from per-task deltas. A gain concentrated in
  one of six tasks leaves the tier mean inside its own band: gpt-4o-mini's +11.7pp sits against a 1σ band of
  11.7pp, and promotion needs 1.96σ, or 22.9pp. Clearing that needs gains spread across tasks, or more tasks.
  More reps alone will not do it: the gate prints runsNeeded of about 650-710 per cell.

## Confounds and limits

1. **The arms differ by 32 commits, not only the mechanism.** See What is under test. Seven non-mechanism
   commits touch the exercised packages, on channel, gateway, and persona paths the driver does not use. This
   is not a one-commit A/B.
2. **The sanitizer is cherry-picked into the off arm.** It is a provider-boundary change, the same in both
   arms. The off arm's Gemini runs therefore measure `f2d961969` plus the sanitizer, which is not a historical
   commit. That was intended (brief): without it, the off arm's Gemini csf cells are void.
3. **The stub path is unexercised.** 0 stub calls in 300 runs. This matrix shows that stubs do no harm here and
   cost about 1.8-2.2K schema tokens per iteration. It does not show that stubs recover a needed index tool.
   Every needed tool already ships through the requested-write/lookup floor. A task whose needed tool falls
   outside that floor would test the stub path. There is none in this suite.
4. **qwen3:4b at k=5.** The reason is wall-clock time. pass^8 is not evaluated on that tier.
5. **Small-surface tasks are ports, not the frozen H3 suite** (as in the first run). On Gemini they are
   byte-identical between arms.
6. **`--activations 30`** was set by the brief. The mechanism changed the iteration-1 surface in every on-arm
   csf run, and on the gpt-4o-mini and qwen3:4b small tasks.
7. **Host conditions** (`chunks.log`: 26 chunk starts, 16:20 to 18:02 EST): 1-minute load average 1.3 to 12.8.
   Another agent's `mimo-v2.6` was resident at 6 starts, all during API-tier chunks. At all 14 qwen3:4b chunk
   starts only `qwen3:4b` was resident. This affects wall time, not grading.

## Findings for other wardens (not fixed here)

- **G1 (kernel-warden, allocator):** native-FC index stubs are not counted in the allocation's `spent`. They
  cost about 61-68 tokens each, and 30-32 of them ship on every iteration (about 1.8-2.2K tokens, 36-43% of the
  iteration-1 schema total). The budget therefore undercounts what it governs. Bill them in `spent`, or cap the
  stub count, or ship stubs only when the floor did not already cover the request. 0 stub calls in 300 runs
  makes the last option the one to test.
- **G2 (kernel-warden, allocator):** a tool that succeeds is pinned at full. On the paid tiers this overran the
  4,000 budget on 29-30 of 30 csf runs. `notion-update-page` at full is 3,278 tokens after it already succeeded
  once. Consider pinning at the presentation it succeeded with (compact) rather than at full.
- **G3 (harness-warden, gate):** the coded rationale "within the noise floor; no measurable effect" is printed
  even when a tier's run-paired McNemar is p=0.016 and a task's Fisher p is 0.003 (gpt-4o-mini). The tier SE
  comes from the spread of per-task deltas, so a gain concentrated in one task can never reach significance at
  tier level. The per-task veto addresses that asymmetry for losses only. Either is defensible policy. The
  "no measurable effect" wording overstates it.
- **G4 (ablation driver, this warden):** the `indexPromotionTurns` counter conflates allocation churn (a tool
  dropping out of compact and returning) with promotion. Future drivers should count only `reason: "promoted"`
  entries.

## Recommendation

**Keep `disclosure: "auto"` opt-in.** It now clears every safety condition the first run failed:
- no task regression;
- false successes are down or level on every tier;
- 63% fewer billed tokens on both paid tiers.

It does not clear the promotion bar, and the gate's tier test could not be cleared by this suite even with a
large real gain. Next steps, in order:
1. Fix G1 (count stubs in the budget, or drop them when the floor covers the request) and G2 (pin at the
   succeeding presentation). Both cut tokens without touching accuracy, and neither needs a re-ablation to be
   safe.
2. A default-on decision needs gains across more than one task class, not more reps of these 6 tasks. Add
   MCP-surface tasks where the needed tool is *not* the requested write or its lookup tool, so the stub path is
   actually exercised. Then re-gate.

## Recorded

```
bun run rax -- eval gate --report <data>/session-report.json --baseline alloc-off --candidate alloc-on --activations 30 \
  --weakness "tool schemas are 78-96% of per-iteration input; first allocator A/B (b1a3859f, re-gated REJECT) collapsed csf-update because lookup tools were index lines and index lines are uncallable on native FC" \
  --hypothesis "2b0f90dc0: the tool schema allocator (disclosure auto, 4000-token schema budget, default on every tier) with the requested-write + same-server lookup floor and native-FC index stubs cuts billed tokens without losing accuracy; off arm f2d961969 + Gemini sanitizer 3c7bd53c5" \
  --weakness-ref 2026-12-01-tool-schema-allocator-ablation-rerun \
  --ledger wiki/Research/Harness-Reports/improvement-ledger.json
```

Ledger entry `04f171eb`, decision `opt-in`.

## Raw data

In `2026-12-01-tool-schema-allocator-ablation-rerun/`:
- `runs.jsonl`: the 300 counted runs.
- `session-report.json`: the gate input, regenerated with corrected labels.
- `preflight.jsonl`: 36 zero-token records.
- `chunks.log`: per-chunk load and Ollama residency.
- `loops.log`: per-run console lines.
- `tool-schema-allocator-ablation.ts.txt`: the driver.
- `chunk.sh.txt`, `loop.sh.txt`: the chunk runner and the arm alternator.

Traces are in `~/.cache/ra-ablation-d1/traces/` and are not durable. The first run's cache data was moved to
`~/.cache/ra-ablation-d1/run1/`. To reproduce, copy the driver to `.ts` in an arm's `packages/benchmarks/src/`
and run `bun tool-schema-allocator-ablation.ts report --in runs.jsonl --out session-report.json`. Then run the
gate command above.
