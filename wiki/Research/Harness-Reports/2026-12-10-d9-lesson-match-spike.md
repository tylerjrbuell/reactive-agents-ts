---
type: research
status: complete
created: 2026-12-10
tags: [learning, d9, spike, tool-argument-lesson]
---

# D9 spike: would a tool-argument lesson have matched later failures?

Rule written before any measurement. Source: the build rule in [[2026-12-09-d9-learning-loop-map]].

## Pre-stated rule

- Build only if (a) lessons from earlier runs match at least 30% of later argument-validation failures AND (b) the remembered shape validates in at least 80% of those matches. Else DO-NOT-BUILD.
- Argument-validation failure: a `tool-call-end` with `ok` false whose `error` matches the audit's `ARG_ERR` pattern (`2026-12-02-learning-pipeline-audit/scan-fail-then-succeed.ts`). Replaced calls (`isReplacedCall`: harness answered, tool did not run) and `notExecuted` calls are dropped before counting.
- Lesson: within one run, an argument-validation failure of tool T, paired with the next successful (not replaced) call of T in the same run. Lesson = (T, top-level key set of the failing args) mapped to the shape of the working args (leaf path to JSON type, values dropped).
- Match: a test-split failure with the same tool name and same failing key set as a train-split lesson.
- Validates: the tool schema is not in the trace (no schema field in any event), so use the fallback: the remembered working shape equals the shape of the next success of that tool in the same test run. Denominator = matches that have such a later success (only those are checkable).
- Split: runs with tool calls ordered by `run-started` time; first 70% train, last 30% test. Pinned before measuring.
- Corpus: `packages/benchmarks/golden`, every `.jsonl` under `wiki/Research/Harness-Reports`, `~/.reactive-agents/traces`; loaded with `parseTrace` (skip counts reported). Primary cut = all runs. Secondary cuts (reported, not the rule) = real-provider runs only, and runs after `dc7cab369` (in-run recovery hint, 2026-12-01).
- Scratch code: `2026-12-10-d9-lesson-match-spike/extract.ts`.

## Corpus and split

5501 `.jsonl` files loaded, 0 unreadable, 184 held no events. Lines not loaded: 28254 `duplicate-seq`, 3243 `not-an-event`, 185 `invalid-json`, 63 schema rejects. 1921 runs have at least one executed tool call. Train 1344 runs (up to about 2026-11-19), test 577 runs (to 2026-12-10). Train holds 203 argument-validation failures, 140 later recovered, giving 39 lesson keys over 18 tools from 75 runs.

## Results (primary cut: all runs, pinned split)

| Measure | Value |
|---|---|
| Test-split argument-validation failures | 125 (66 runs) |
| Matched by a train lesson (same tool, same failing key set) | 6 = **4.8%** (threshold 30%) |
| Matched by tool name alone (looser, not the rule) | 14 = 11.2% |
| Matches with a later success to check | 6 |
| Remembered shape equals later success shape | 6 of 6 = 100% (threshold 80%) |

Per tool, test split:

| Tool | Failures | Matched | Validated |
|---|---|---|---|
| notion/notion-create-pages | 81 | 0 | 0 |
| notion/notion-update-page | 14 | 0 | 0 |
| umami/get_website_metrics | 6 | 5 | 5 |
| umami/get_website_stats | 6 | 0 | 0 |
| add_object | 3 | 0 | 0 |
| umami/get_events | 3 | 0 | 0 |
| 9 other tools, 1 to 2 failures each | 12 | 1 (umami/get_website_traffic) | 1 |

Sensitivity cuts (same split rule):

| Cut | Runs (train/test) | Test failures | Matched | Match rate | Validated |
|---|---|---|---|---|---|
| all runs (primary) | 1344 / 577 | 125 | 6 | 4.8% | 6/6 |
| real providers only | 1334 / 573 | 125 | 6 | 4.8% | 6/6 |
| after `dc7cab369` | 200 / 86 | 7 | 2 | 28.6% | 2/2 |
| real providers, after `dc7cab369` | 196 / 85 | 8 | 3 | 37.5% | 3/3 |

## Findings

- Primary rule fails on match rate by a wide margin (4.8% vs 30%). Validation passes (6/6) but n is 6.
- One tool dominates: 81 of 125 test failures (65%) are `notion/notion-create-pages`, 14 more are `notion/notion-update-page`. The chronological split puts every Notion failure in test, so train holds no Notion lesson and the trigger case scores 0 by construction. Failures cluster in time and in one tool; part of the miss is a split artifact.
- One tool dominates the matches too: 5 of 6 are `umami/get_website_metrics`. Lessons come from 18 tools, most from 1 to 5 runs each.
- After the in-run recovery hint, argument-validation failures are rare (46 train + 7 test in 286 runs; 14 of the 46 train failures recovered). The post-hint cuts reach 28.6% and 37.5% on 7 and 8 failures, carried by `notion/notion-create-pages`. Anecdote, not evidence; the rule was pinned on the all-runs cut.
- "Validates" is lenient: it shows the remembered shape equals a shape that worked, not that it passes the recorded schema.
- Not measured: failed attempts per recovered pair under the new hint (the map's drop test).

## Verdict: DO-NOT-BUILD

Pinned rule: match 4.8% is below 30%. Validation 100% cannot rescue a failed match gate. Revisit if the post-hint corpus grows past about 50 argument-validation failures over at least 5 tools, or if one tool (Notion) is confirmed to own the failures. Then the smallest slice is the one in the 2026-12-09 map: distiller in the `reasoning-post-think.ts` write path, `query` tool filter with recoveries first, two trace events, default off, a per-tool lesson. Nothing built here.

Files: `2026-12-10-d9-lesson-match-spike/extract.ts`, `out-{all,real,post,realpost}.json`.
