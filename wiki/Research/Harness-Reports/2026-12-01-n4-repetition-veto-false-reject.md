---
type: harness-report
status: complete (verdict PASS; veto shipped default-on)
created: 2026-12-01
tags: [harness, n4, verifier, degenerate-repetition, max-tokens, false-reject, zero-token, ablation]
---

# N4 repetition veto: zero-token false-reject audit and max_tokens escalation evidence

**Purpose:** record the evidence for shipping the N4 degenerate-repetition veto default-on. The veto is the terminal verifier check `output-not-degenerate-repetition` (reject). The record also covers the bounded follow-up budget after a `max_tokens` stop. Both landed in commit `ec3927ee0` ("fix(reasoning): bounded output budget after max_tokens; a looping reply never ships as the answer (N4)").

**Who ran it:** ablation-warden ran the audit on 2026-11-30 and returned PASS. Its write to this directory was blocked by ownership. harness-warden wrote this record and re-derived every figure from the audit's `results.json`. Two figures differ from the hand-off summary; see [Corrections](#corrections).

**Cost:** zero tokens. Everything below comes from recorded traces and bench results.

## Mechanism under test

`packages/reasoning/src/kernel/capabilities/verify/degenerate-repetition.ts`:

- Split the answer on whitespace. Answers under 300 words are never judged.
- Score = share of 8-word shingles that already appeared earlier in the text. A loop of period P words over N words scores about 1 - P/N.
- Reject when score >= 0.90.

The trigger was coding-spike run `01M8QKF4925NV5QTXJV377ZDMW`. After a `max_tokens` stop, qwen2.5-coder:7b got a follow-up budget of 32090 tokens (flat 64000, clamped to the window). It produced 13,521 tokens of one file-read + file-write block repeated about 70 times. That answer passed every verifier check and shipped as a success.

## Pre-registration

Fixed before scoring:

| Outcome | Verdict |
|---|---|
| 0 legitimate final answers score >= 0.90, and the spike loop scores >= 0.90 | **PASS** (default-on) |
| Any legitimate answer scores >= 0.90 | **OPT-IN** (ship behind a flag) |
| Spike loop scores < 0.90 | **REWORK** |

The threshold (0.90) and minimum length (300 words) were not tuned after scoring.

## Corpus

Every recorded final answer of >= 300 words, deduplicated by SHA-1 of the text. Final answers are `run-completed.output` in trace JSONL and `output` / `finalAnswer` / `final_answer` / `answer` fields in bench JSON.

| Source | Raw answers >= 300 words | Unique |
|---|---:|---:|
| `~/.reactive-agents/traces/**/*.jsonl` | 424 | 421 |
| `~/campaign-traces/**/*.jsonl` | 98 | 98 |
| `packages/benchmarks/**` + `wiki/Research/**` JSONL | 87 | 83 |
| `packages/benchmarks/**` + `wiki/Research/**` + `~/campaign-traces/**` JSON | 309 | 263 |
| `packages/replay/**` fixtures | 0 | 0 |
| **Total** | **918** | **865** |

Dedup runs across sources in scan order, so a text counts under the first source that saw it.

## Score distribution (865 unique final answers)

| Score bin | Count |
|---|---:|
| 0.9 - 1.0 | 1 |
| 0.8 - 0.9 | 1 |
| 0.7 - 0.8 | 1 |
| 0.6 - 0.7 | 1 |
| 0.5 - 0.6 | 1 |
| 0.4 - 0.5 | 1 |
| 0.3 - 0.4 | 7 |
| 0.2 - 0.3 | 14 |
| 0.1 - 0.2 | 20 |
| 0.0 - 0.1 | 818 |

## High scorers, labelled

| Score | Words | Run / file | Recorded status | Label |
|---:|---:|---|---|---|
| 0.975 | 5426 | `01M8QKF4925NV5QTXJV377ZDMW` | success | **Spike loop (target).** Starts `<tool_use> tool: file-read path: src/strings.ts ...` and repeats. Caught. |
| 0.897 | 7392 | `01M6HTJEEGKHFT4KWCAJMCVCP9` (h3 qwen3:4b rw-3) | success | **Loop, missed.** Real opening ("Okay, let's tackle this. The user wants a report based on the employees.csv data..."), then loops to the end. |
| 0.786 | 1737 | `01M6Y4DHEZ1SNHVF6RQ0DR04VH` | success | **Loop, missed.** Real opening ("The user is asking for other movies/shows similar to 'Prep & Landing'..."), then loops to the end. |
| 0.606 | 4688 | `wiki/Research/Harness-Reports/_archive/bench-HEAD-14135d6d.json`, `ablation[7]` rw-8 cogito-8b ra-full run 2 | pass (bench row) | **Not a legitimate answer.** April 2026 harness output: 18 echoed `code-execute` failures (`{"executed":false,"error":"... Unexpected export ..."}`) plus 18 `Task incomplete — missing_required_tool` markers, then a short closing paragraph. Below threshold either way. |
| 0.531 | 4919 | `01M715D88STZNR1M4Z0H0RSTXH` | failure | **Highest legitimate.** "Crypto Analysis Report — XLM / XRP / BTC". The report body appears twice; the second copy starts at char 17,224 of 32,513. |
| 0.465 | 4655 | `01M7R7QJTAWSX67N9QT75D0HT1` | failure | Highest legitimate excluding the duplicated report. Airbnb search-result JSON (repeated keys, varying values). |
| <= 0.397 | | 859 others | | Ordinary prose, code and reports. |

## Verdict: PASS

- Spike loop scores 0.975 >= 0.90. Caught.
- 0 legitimate answers score >= 0.90. Highest legitimate: 0.531. Margin to threshold: 0.369.
- Only one of 865 answers reaches 0.90: the spike.

The veto shipped default-on in `ec3927ee0`. No quality ablation was needed: the check only rejects, and over this corpus it rejects nothing but the spike.

## Known recall gap

Two loops that shipped as successes score under 0.90: `01M6HTJEEGKHFT4KWCAJMCVCP9` (0.897) and `01M6Y4DHEZ1SNHVF6RQ0DR04VH` (0.786). Both start with real text and then loop until the end. The real opening adds unique shingles, so the whole-text share stays below the threshold.

Suggested follow-up (not shipped, needs its own pre-registered audit): also score a tail window, for example the last N words. A reply that ends in a loop would then fail even with a real opening. Lowering the whole-text threshold is not the fix: the duplicated report at 0.531 shows legitimate text can reach above 0.5.

## Secondary: per-turn scores (not judged by the veto)

The script also scored every assistant turn of >= 300 words in `llm-exchange` events: 1,217 unique turns not already counted as final answers. Bins: 0.9: 2, 0.8: 4, 0.7: 1, 0.6: 4, 0.5: 2, 0.4: 28, 0.3: 51, 0.2: 32, 0.1: 63, 0.0: 1030. The two turns >= 0.90 are a cogito:8b stock-list turn (`01M7QZPFT3TE0YJ13XYEHGBFX4`, 0.953) and a llama3.1 turn of repeated "Written to ..." lines (`01M7B6DMMT2GF10YBAW0RQSNFH`, 0.945). The veto only reads the final answer, so these do not affect the verdict. They show that intermediate turns do loop. A per-turn veto would need its own false-reject audit.

## max_tokens escalation evidence

Change in `ec3927ee0`: after a `max_tokens` stop, the follow-up budget is `min(64000, 4 x the cap that truncated)`, still clamped to the window. Before, it was a flat 64000.

From the same trace scan (`llm-exchange` events):

| Measure | Count |
|---|---:|
| Model calls scanned | 41,072 |
| Stop reasons | end_turn 27,616; tool_use 10,914; error 244; max_tokens 242; STOP 21; missing 2,035 |
| `max_tokens` stops | 242 |
| ... with a later call in the same run | 221 |
| ... with a later call that records `tokensOut` | 200 |
| ... of those 200, follow-up `maxTokens` above the truncating cap | 96 |
| ... of those 200, follow-up `maxTokens` at least 2x the truncating cap | 93 |
| ... of those 200, follow-up output above 4x the truncating cap | **4** |

The four follow-ups above 4x:

| Run | Model | Cap | Follow-up budget | Follow-up output | Ratio | What it was |
|---|---|---:|---:|---:|---:|---|
| `01M8QJPQH9ADVR8A6A5093FATK` | qwen2.5-coder:7b | 1200 | 32090 | 32090 (max_tokens again) | 26.7x | N4 loop |
| `01M8QKF4925NV5QTXJV377ZDMW` | qwen2.5-coder:7b | 1200 | 32090 | 13521 | 11.3x | N4 spike loop |
| `01M4SYAZVTR33YHEDV5QCQ4PW2` | phi4-mini-reasoning | 2000 | 64000 | 12372 | 6.2x | failed run, hidden thinking |
| `01M4SY7WJ6HVS4V2KX10GW00KH` | phi4-mini-reasoning | 2000 | 64000 | 11295 | 5.6x | failed run, hidden thinking |

Every other follow-up used at most 2.85x the cap (next: phi4-mini-reasoning `01M4V09PW55DJK02APXBNDCJZE`, 3425 / 1200). A 4x bound would not have cut any follow-up that the recorded runs used productively. It cuts only the two loops and the two failed hidden-thinking runs.

## Corrections

Corrections to the hand-off summary, re-derived from `results.json`:

1. **"200 with a follow-up, 93 raised".** 221 `max_tokens` stops have a later call in the same run. 200 of them record `tokensOut`; the 4x analysis uses those 200. Of the 200, 96 raised the budget above the truncating cap. 93 is the count raised to at least 2x the cap. The conclusion is unchanged: the >4x and <=2.85x figures match exactly.
2. **"Max legitimate 0.531".** Correct, but the summary skipped the 0.606 entry in `bench-HEAD-14135d6d.json`. That entry is an April 2026 dump of tool errors and `missing_required_tool` markers, not a legitimate answer. It is listed above so the ranking has no hidden row. It is below threshold either way, so the verdict is unchanged.

All other headline figures match `results.json`. Those figures: 865 unique answers and per-source counts, spike 0.975, recall-gap scores 0.897 and 0.786, 41,072 calls, 242 stops, 4 above 4x, max 2.85x otherwise.

## Reproduce

```bash
bun wiki/Research/Harness-Reports/2026-12-01-n4-repetition-veto-false-reject/score.ts /tmp/n4-results.json
```

`score.ts` (this report's sibling directory) is the audit script, archived verbatim except for a header comment. It imports the shipped detector by absolute path. If the repo is checked out somewhere else, update that path. It reads local trace stores (`~/.reactive-agents/traces`, `~/campaign-traces`), so counts will drift as new runs land. `results.json` is not archived because it holds answer excerpts. This harness-warden pass did not re-run the script; a CI mirror was running at the time. All figures come from the 2026-11-30 `results.json` (93,374 bytes).
