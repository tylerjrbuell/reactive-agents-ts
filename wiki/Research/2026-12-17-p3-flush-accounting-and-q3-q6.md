---
type: research
status: draft
created: 2026-12-17
tags: [memory-flush, token-accounting, h3, honest-claims, rsi]
---

# P3 memory-flush token accounting, and Q3-Q6 repo greps

Zero-token, docs-only. No model calls and no source changes. Source questions: P3 and Q3-Q6 in the 2026-12-17 RSI/frontier-reasoning research pass (kept in the orchestrator's memory, not in the repo). Every figure below is read from files already in the repo. Anything inferred is labelled **ESTIMATE**.

## 1. P3: tokens the memory-flush extraction pass uses per run

### Headline

**The extraction pass has no direct per-run token measurement in the repo.** No stored trace or result file isolates the flush extraction call. What exists is an upper bound from the 2026-08-21 ablation (`wiki/Research/Ablations/2026-08-21-memory-bootstrap-flush-default-on.md`), and it is confounded.

### What the mechanism does (code, read this session)

- Gate: `packages/runtime/src/engine/phases/memory-flush.ts:119-126`. The LLM extraction runs only when the response is over 200 chars or at least 2 tool results exist. Trivial runs skip the phase (`memory-flush.ts:71-77`).
- Call: `packages/memory/src/extraction/memory-extractor.ts:149-166`, `MemoryExtractorTier2Live`. One `llm.complete` call: system prompt `EXTRACTION_PROMPT` (`:125-137`), the last 20 messages each cut to 500 chars, `maxTokens: 1024`. The call falls back to heuristic extraction on error or unparseable output (`:167-184`).
- Input assembled by the flush phase (`memory-flush.ts:130-141`): task text capped at 1000 chars, each tool result capped at 500 chars, last response capped at 2000 chars.
- **Size bound by construction (ESTIMATE, not measured):** the input is at most about 20 x 500 chars plus the fixed prompt. That puts input in the low thousands of tokens at most, plus up to 1024 output tokens. The real figure depends on tokenizer and run shape.

### Upper bound from the ablation (session 1, memory ON minus OFF)

Session 1 is where flush runs; the injected recall block is empty then (nothing persisted yet). So the session-1 ON-OFF gap contains the extraction call plus any difference in how the agent behaved.

| Tier | n | Session-1 tokens ON (mean) | Session-1 tokens OFF (mean) | Gap | Source cells |
|---|---|---|---|---|---|
| ollama/cogito:14b | 4 | 3334 | 2016 | **+1319** | ablation report, per-cell table |
| ollama/qwen3:14b | 3 | 4933 | 2704 | **+2229** | ablation report, per-cell table |

Why this is an upper bound, not the extraction cost:

1. Tokens in that script come from summing `llm-exchange` trace events (`packages/benchmarks/src/memory-bootstrap-ablation.ts:142-170`). **Unverified: whether the flush's extraction call emits an `llm-exchange` event at all.** The call goes through the memory layer's bridged `LLMService.complete` (`packages/runtime/src/runtime.ts:940-955`), not the kernel. If it emits no event, the measured gap contains no extraction tokens and is pure behaviour difference. I did not find an emission site in `packages/runtime/src`, `reasoning/src` or `llm-provider/src` (grep for the literal `"llm-exchange"` hit only trace readers). Either way the gap is not a clean measure.
2. Session 1 ON and OFF are different runs of a stochastic model. OFF session-1 values spread widely on qwen3 (2470 to 3014 across 3 runs), so the gap carries noise of the same order as part of the gap.
3. n is 4 and 3.

Session-2 gaps (cogito: ON about 3219 vs OFF about 1614) are mostly the injected recall block, not flush. The ablation report folds both into one overhead number (+80.6% and +120.9%), so **that headline cannot be attributed to the extraction pass.** The report's own text says overhead is "dominated by the memory-flush LLM extraction pass plus the larger session-2 prompt" without separating them; the data does not separate them either.

### Baseline for a later delta curator

- Safe statement: total memory ON overhead was +1319 / +2229 tokens in session 1 and +1606 / +2751 in session 2 (computed from the same tables: cogito ON 3219 vs OFF 1614 mean; qwen3 ON 4168 vs OFF 1417 mean). Neither session isolates extraction.
- To get the real number, a later step needs one of: a per-call token event for the extraction call, or a run with extraction disabled and recall left on. Both need code or a run, outside this docs-only task. Recommend adding a named trace fact for the flush extraction call before any P3 build, so the baseline is measured, not inferred.

## 2. Q3: serving-stack confounds (error, truncation, malformed-call rates per tier)

Data: `wiki/Research/Ablations/2026-11-06-progress-aware-exit/results-*.json` (19 files, H3 plus long-horizon, four arms a0-a3 per tier, so cells are pooled across arms, not independent runs).

| Tier | Cells | `status: error` | Solved cells |
|---|---|---|---|
| cogito:8b | 72 | 0 | 0 |
| qwen3:4b | 75 | 3 | 18 |

- 3 of 147 cells (2.0%) errored, all on qwen3:4b (`status` field). `causeLabel` for those three reads `aborted`.
- `causeLabel` on qwen3:4b also includes `success-with-warning` (3) and `unexplained` (1).
- **Not answerable from these files:** per-call `llm_error`, malformed tool call and truncation rates. The cell JSON carries `status`, `causeLabel`, `failureModes` and `traceFile` but not per-call error counts. Getting them needs the referenced trace JSONL, which is not committed for this directory (only 9 trace fixtures under `packages/trace/tests/fixtures/h3-*.jsonl` are in the repo). The cell grep gives a cell-level rate only.
- Instrument note: `h3/report.ts:59-75` computes billed tokens from trace files; cells without a trace are excluded from means (`verdict.ts:86-90`, `tokenUnknown`).

## 3. Q4: tool-error recovery taxonomy (Tool-Skip, Result-Ignore, Output-Fabrication)

Same 147 cells, `causeLabel` counts:

| Tier | Labels (count) |
|---|---|
| cogito:8b | stall-after-work 24, wrong-answer 18, never-engaged 12, verifier-reject 9, loop-after-work 6, tool-failure 2, wrong-tool-arg 1 |
| qwen3:4b | wrong-answer 42, none 15, stall-after-work 7, verifier-reject 4, success-with-warning 3, aborted 3, unexplained 1 |

- No label maps onto the three ToolFailBench classes. Closest candidates: `tool-failure` (2) and `wrong-tool-arg` (1) are tool-side; `never-engaged` (12) is a possible Tool-Skip proxy; `wrong-answer` (60 total) could hide Result-Ignore or Output-Fabrication. **The mapping is a guess; the labels do not distinguish them.**
- Honest result: the existing taxonomy has no way to count the three classes. A zero-token answer needs a trace-level classifier, which is new code.

## 4. Q5: billed tokens per solved task

Same pooled cells (arms pooled; **not** a per-arm or per-task figure):

| Tier | Total billed tokens, all cells | Solved cells | Billed tokens per solved cell |
|---|---|---|---|
| cogito:8b | 1,177,735 | 0 | undefined (nothing solved) |
| qwen3:4b | 1,699,554 | 18 | **94,420** |

- The qwen3:4b figure divides all billed tokens (solved and unsolved cells) by solved cells, which is the cost of a correct answer including wasted attempts. Billed tokens in solved cells alone: 218,160 (mean 12,120 per solved cell).
- Caveat: cells here are ablation arms of one mechanism (progress-aware exit), a0-a3 differ by design, and 3 cells lack a clean status. Treat the number as one worked example of the metric, not a tier cost profile. The ledger (`wiki/Research/Harness-Reports/improvement-ledger.json`) records lift and token percent only; I did not re-derive per-success cost from it.

## 5. Q6: does H3 resist being optimised against (hidden-check structure)

Read of `packages/benchmarks/src/h3/tasks.ts`, `long-horizon-tasks.ts`, `freeze.ts`:

- **Checks are deterministic and hidden from the agent's fixtures.** Hidden checks are `hidden-check.ts` fixtures (`tasks.ts:104-114`, `long-horizon-tasks.ts:291,318,348`), a regex over final output (`tasks.ts:183,201`), or abstention scoring (`tasks.ts:12-13`).
- **Pinning, not randomisation.** Fixtures come from a fixed-seed LCG (`tasks.ts:20-27`, seed 1103 for the first). The task definition pins a sha256 per task in `h3-manifest.json`. A proposer can read the task source and the exact expected constants (for example `TOTAL_UNITS`, `LOW_STOCK` computed in the same file). **Weak point:** the answers are derivable from the repo by anyone with read access, and the exact-match checks (`totalUnits correct`, `out-N.txt is n*2`, `mean within 0.01`) test literal values.
- **Regex checks are narrow and string-specific.** `tasks.ts:183` accepts any output containing `RC-7392-QZ` and not `RC-0001-AA`; `tasks.ts:201` accepts `1343` or `1,343`. A model that emits several candidates (one correct plus others) can pass `:201`. **ESTIMATE:** a false-positive rate is plausible there; I did not test it.
- **No randomised-variant arm exists.** I read the three H3 task files and saw only the fixed LCG seeds; I did not run a dedicated grep for variant generation, so treat this as read-through, not exhaustive.
- Verdict: hash manifests protect against silent edits, not against an optimiser that reads the repo. Q6's escalation condition (weak checks found, so consider a Haiku spike) is met in part for the two regex tasks and the literal-value checks. Spec a seed-randomised variant arm before any proposer targets H3.

## 6. What this note does not show

- No measured extraction-pass token count. Section 1 gives only a construction-based size bound (ESTIMATE) and a confounded session-1 gap.
- No per-call error, truncation or malformed-call rates (needs traces not in the repo).
- No mapping of failures to the three tool-error classes.
- Q5's one figure pools arms of a single mechanism ablation.
- Q6 is a read of check structure; no exploit was attempted.
