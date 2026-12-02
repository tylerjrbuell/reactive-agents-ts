---
type: research
status: complete
created: 2026-12-02
tags: [harness-report, spike, small-models, act-or-answer, duplicate-guard, lean-thinking, seed, cogito, qwen3, gemma4]
---

# Small-model lever spikes: zero-token trigger counts for L1, S1, L2 (plus L5 seed feasibility)

**Owner:** harness-warden. **Question:** an outside advisor ranked levers for a large small-model lift. Before anything
is built (owner rule: spike before build), how often does each lever's trigger fire in traces we already have, and does
the trigger line up with failures? **Method:** zero tokens. Trace scans with `bun` plus `rax:diagnose attribute`. No
live model call. Script: [scan.ts](2026-12-02-small-model-lever-spikes/scan.ts) (run from the repo root; prints the
aggregates every table below is built from).

## Verdicts

| Lever | Claim tested | Call | One-line reason |
|---|---|---|---|
| **L1** act-or-answer on by default | cogito idles on think turns | **GO, narrow** | cogito:8b stalls on 27-32% of eligible turns at v0.19 HEAD. A second stalling tier exists now: gemma4:e4b, 19-23% on the MCP regression corpora. qwen3:4b no longer stalls (0%). Next: an ablation, not a default flip |
| **S1** duplicate-read steering hurts | refusal-tag runs fail more | **KILL as stated** | The fail gap does not hold across tiers (it flips on qwen3:4b and gemini-2.5-flash). The signal fires in runs that are already off track. For cogito the steer is *ineffective*, which is not the same as harmful |
| **L2** thinking spent on read-only turns | 20% of qwen3:4b billed | **KILL** | Confirmed size (17-24%), but the lever already exists as `leanThinking`. It was ablated 2026-11-16 at −11.1 pp on qwen3 and cogito. Local tiers are token-free, so the only gain is latency |
| **L5** seeded sampling | is a seed passed? | **No seed anywhere.** Feasible and small, as a measurement instrument only | See L5 for the two other pins a replayable run needs |

## Corpora

All local traces, grouped by the depth-0 `run-started.model`. Runs with no think turn are excluded (plan strategy
cells such as `h3-plan-only`, `ab-trap-4` and `rw-3`), and so are test fixture models (`test-model` and similar).
`packages/benchmarks/benchmark-traces/h3-v020-rc` is excluded because a live mission is still writing it.

| Corpus | Runs scanned | `actOrAnswer` / source in `run-started.config.mechanisms` |
|---|---|---|
| `benchmark-traces/*.jsonl` (loose) | 31 cogito:8b | key absent (predates the field) |
| `benchmark-traces/h3`, `h3-baseline-1104`, `h3-after-*` | 90 + 90 + 45 | key absent |
| `h3-v019-final-{qwen3-4b,cogito-8b}`, `h3-v019-rerun-*` | 45 + 45 + 53 + 45 | `false` / `explicit` (the bench pins it off) |
| `2026-12-02-small-model-regression/results-*` | 117 gemma4:e4b, 33 qwen3.5, 9 gemini-3.5-flash, 1 qwen3:4b | `false` / `default-off`, or key absent |
| Cortex `~/.reactive-agents/traces` | 1,643 non-fixture runs across 58 models | `false` / `explicit` or `default-off`, or key absent |

No corpus ran act-or-answer forcing. There are zero `guard-fired {guard: "act-or-answer"}` events. Every stall count
below is therefore an unforced baseline.

## L1: idle think turns (act-or-answer)

**Definitions.** An *eligible turn* is a think turn (`llm-exchange`, `purpose: "think"`) that is not the run's last
think turn and that had a domain tool on the wire (meta tools such as `recall`, `todo` and `final-answer` do not count).
- *native*: the turn returned a native tool call.
- *text*: the turn emitted a call as text and the extractor recovered it (`guard-fired tool_call_extracted`,
  `metadata.source: "text"`).
- *idle (loose)*: neither of the above, and not cut off (`max_tokens`). This is the 2026-11-07 ablation's proxy.
- *idle (strict)*: idle, **and** a later turn in the same run made a domain call. This proves the work was still open
  when the model idled, so it approximates the kernel's `noCallStalls`.

### Per tier, all corpora (tiers with ≥ 40 eligible turns)

| Tier | Runs | Eligible turns | Native | Text | Idle loose | **Idle strict** | Strict % | Loose % |
|---|---|---|---|---|---|---|---|---|
| **cogito:8b** | 276 | 1,048 | 438 | 114 | 483 | 274 | **26.1** | 46.1 |
| **gemma4:e4b** | 183 | 425 | 357 | 1 | 67 | 51 | 12.0 | **15.8** |
| **qwen3:4b** | 271 | 830 | 636 | 0 | 145 | 78 | 9.4 | **17.5** |
| gemini-4-argon (paid) | 5 | 44 | 36 | 0 | 8 | 6 | 13.6 | 18.2 |
| qwen/qwen3.8-27b | 39 | 58 | 46 | 0 | 12 | 2 | 3.4 | 20.7 |
| grok-4 | 38 | 52 | 47 | 1 | 4 | 3 | 5.8 | 7.7 |
| cogito:14b | 61 | 96 | 88 | 0 | 8 | 4 | 4.2 | 8.3 |
| gemini-2.5-flash | 136 | 573 | 528 | 0 | 45 | 20 | 3.5 | 7.9 |
| qwen3.5:latest | 92 | 243 | 236 | 0 | 7 | 4 | 1.6 | 2.9 |
| mimo-v2.6:latest | 528 | 1,543 | 1,508 | 0 | 25 | 13 | 0.8 | 1.6 |
| bonsai-2:27b | 96 | 269 | 268 | 0 | 1 | 1 | 0.4 | 0.4 |
| NVIDIA Nemotron-3.5 Bolt E4B | 66 | 113 | 111 | 0 | 0 | 0 | 0.0 | 0.0 |

### Above 15%, split by corpus (the HEAD picture)

| Tier | Corpus | Eligible | Strict % | Loose % | Text % |
|---|---|---|---|---|---|
| cogito:8b | `h3-v019-final` | 210 | **31.9** | 40.0 | 17.6 |
| cogito:8b | `h3-v019-rerun` | 204 | **27.5** | 35.8 | 16.7 |
| cogito:8b | `h3-baseline-1104` | 178 | 18.0 | 43.3 | 14.6 |
| qwen3:4b | `h3-v019-final` | 149 | **0.0** | 3.4 | 0 |
| qwen3:4b | `h3-v019-rerun` | 176 | **0.0** | 2.8 | 0 |
| qwen3:4b | `h3-baseline-1104` | 185 | 18.9 | 28.1 | 0 |
| gemma4:e4b | regression `results-head` | 71 | **22.5** | 22.5 | 1.4 |
| gemma4:e4b | regression `results-fix` | 74 | **18.9** | 29.7 | 0 |
| gemma4:e4b | regression `results-fix2` | 35 | **20.0** | 20.0 | 0 |
| gemma4:e4b | Cortex, `default-off` | 117 | 10.3 | 12.0 | 0 |
| qwen/qwen3.8-27b | Cortex | 46 | 4.3 | 26.1 | 0 |

The advisor's "88/257" matches the loose measure on cogito's v0.19 corpora: 157/414 = 38% here.

### What a stall is (content of the strict-idle turns)

| Tier (corpora) | Call-shaped text not recovered | Prose answer / report instead of the write | Empty reply | Plan or intent prose |
|---|---|---|---|---|
| cogito:8b (v0.19, 123 turns) | **69** (for example ```` ```bash file-read <path>``` ```` or `file-read({ path: … })` in a fence) | 27 | 17 | 10 |
| gemma4:e4b (regression + Cortex, 51) | 7 | 17 | **25** | 2 |
| qwen3:4b (Nov `h3` + baseline, 65) | 0 | **55** (writes the analysis in chat instead of `file-write`) | 9 | 1 |

124 of cogito's 274 strict stalls are on turn 0, a "here's the plan" reply. `rax:diagnose attribute --all
h3-v019-final-cogito-8b` agrees. `signal:redirect@unresolved-tool-call-guard` acted in 19 of 60 runs, and
`guard:tool_call_extracted:warn` acted in 19.

### Does stalling go with failing?

| Tier | Fail rate, runs with ≥ 1 strict stall | Fail rate, runs without |
|---|---|---|
| cogito:8b | 83/146 = 57% | 79/130 = 61% |
| qwen3:4b | 16/25 = 64% | 42/216 = 19% |
| gemma4:e4b | 15/30 = 50% | 39/150 = 26% |

### L1 call: GO, narrow (an ablation, not a default flip)

- **For it.** Two tiers stall above 15% on recent code: cogito:8b in H3 and gemma4:e4b in the MCP and Cortex regression
  cells. The 2026-11-07 ablation ([[../Ablations/2026-11-07-act-or-answer-auto/README]]) lacked a second stalling tier,
  and that is why it stopped at OPT-IN. For gemma and qwen3:4b, stalls go with failure (2× the failure rate).
- **Against a default flip.**
  - qwen3:4b stalls 0% at v0.19 HEAD, so `retry` would have nothing to act on.
  - cogito's stalls do *not* go with failure (57% vs 61%). Its top v0.19 failure reason is
    `model:had-evidence-wrong-output` (16 of 33 failed runs), not stalling.
  - More than half of cogito's stalls are call-shaped text the extractor missed. That is an extraction gap that
    forcing would paper over.
- **Next step (needs approval).** An ablation-warden A/B of `actOrAnswer: "auto"` vs off. It runs on gemma4:e4b on the
  regression MCP cells (`mcp-discover`, `mcp-title-auto`, `plan-mcp-auto`) and on cogito:8b on `rw-7`, `lh-1` and
  `h3-todo-heavy`, with k ≥ 5, at the post-v0.20 HEAD.
- **Falsifiers.**
  - Half of gemma's stalls (25/51) are empty replies. If forced requests on gemma also come back empty or wrong, the
    second tier fails and L1 stays OPT-IN.
  - If cogito's lift is again confined to `rw-7` and `lh-1`, the change is a per-task-class prior, not a default.
- **Side finding.** Fenced pseudo-calls are a candidate for the text-call extractor: a fenced `` ```bash file-read
  <path> ``` `` block and `` `file-read({ path })` `` inside a code fence. That cheaper fix belongs to the
  reasoning-package owner. Count first: 69 turns in 2 cogito corpora.

## S1: identical read-only re-reads and the duplicate steer

**Definitions.**
- A *repeat* is a read-only call (same name, canonical args) proposed again with no non-bookkeeping call between the
  two.
- A *signal* is any of:
  - the `DUPLICATE_REFUSAL_TAG` text (`Already done — do NOT repeat.`, `packages/reasoning/src/kernel/capabilities/act/guard.ts:442`)
    in a later turn's messages;
  - `Duplicate gather detected` (`packages/reasoning/src/assembly/gather-dedup.ts:172`) or a `gather-dedup` ledger
    entry;
  - `Loop detected:`, `loop_guidance`, `loop_resolution`, or a loop harness signal;
  - `duplicate_guard` or `repetition_guard`.

| Tier | Runs with the tag (failed) | Repeat + signal, failed/graded | Repeat, no signal, failed/graded | No repeat, no signal | No repeat but a signal |
|---|---|---|---|---|---|
| cogito:8b | 39 (27) | 18/26 = 69% | 2/9 = 22% | 104/196 = 53% | 38/45 = 84% |
| qwen3:4b | 1 (1) | 3/8 = 38% | 4/6 = 67% | 42/212 = 20% | 9/15 = 60% |
| mimo-v2.6 | 31 (16) | 15/29 = 52% | 7/18 = 39% | 45/357 = 13% | 21/48 = 44% |
| gemini-2.5-flash | 2 (1) | 2/3 | 6/9 | 33/111 | 4/4 |
| bonsai-2:27b | 7 (1) | 1/5 | 0/0 | 11/71 | 9/14 |

The advisor's "6 cogito runs with the tag, 4 failed" is `h3-v019-final-cogito-8b` alone (6 tagged runs). All corpora
give 39 tagged cogito runs, 27 of them failed.

**What the model did on the turn after it first saw the steer:**

| Tier, signal | Repeats the same call again | Answers in prose | New read | New act/write |
|---|---|---|---|---|
| cogito:8b, tag (39) | **19** | 16 | 2 | 1 |
| cogito:8b, gather-dedup (19) | **16** | 2 | 1 | 0 |
| cogito:8b, loop line (46) | 7 | **34** | 2 | 2 |
| qwen3:4b, gather-dedup (16) | 2 | **13** | 1 | 0 |
| mimo-v2.6, tag (31) | 8 | 2 | 10 | 10 |
| bonsai-2:27b, tag (7) | 0 | 1 | 3 | 3 |

**Three runs read (one line each):**
- `01M7QQZ93AWGVYJ0VC7YYSTBWP` (h3-todo-heavy). Iteration 6 re-read `notes-3.txt` and got `8 [Already done … Still
  outstanding: write ./out-3.txt …]`. At iteration 7 the model did not re-read: it read `notes-4.txt` (63). Then it
  wrote 126 to out-3, and copied 126 into out-4, out-5 and out-6 without reading notes-5 or notes-6. Score 0.5. The
  steer stopped the loop but not the off-by-one pairing. The pairing hint at `guard.ts:509-521` (2026-11-19) postdates
  this trace.
- `01M7QXZCGRJSJDEBTEFM6SNZZ0` (rw-7). After the tag on its 4th `validator.ts` read, the model re-read it once more and
  re-ran `bun test`. It then emitted `final-answer` as text ("All bugs fixed"), which the stall exit gate ended. Score
  0.67. The note said "Give FINAL ANSWER if all steps are complete" while tests were still red.
- `01M7QY324DJJAHF1A46N75MJ0P` (h3-exact-value). After the tag on its second read of a.json and b.json, the model
  answered 412 + 931 = 1343. It passed.

### S1 call: KILL "the steer hurts"; record "ineffective on cogito"

- The cogito gap (69% vs 22%) rests on 9 untagged-repeat runs. The same split flips on qwen3:4b (38% vs 67%) and
  gemini-2.5-flash.
- Runs where a signal fired *without* a repeat fail even more (cogito 84%), so the signal marks runs that are already
  lost. It is not shown to cause the loss.
- What is real: cogito ignores the steer. 36 of 39 tagged next turns repeat, answer in prose or come back empty, and 1 of 39 does new work.
- Nothing to build. Re-measure on the v0.20 RC traces (`h3-v020-rc`) once that mission ends. All v0.19 traces predate
  the 2026-11-19 pairing hint.
- **Falsifier for a revisit.** In the RC traces, if tagged cogito runs still repeat on more than 40% of next turns
  *and* untagged repeats keep a lower fail rate at n ≥ 20, re-open as "replace the text steer with a forced call"
  (which is L1's mechanism).

## L2: thinking spent on read-only turns

Turn classes, by the turn's native calls: *read* = every call read-only. *act* = any write or compute call. *book* =
bookkeeping only (`todo`, `final-answer`). *none* = no call (answers and stalls). Output tokens include thinking. On
qwen3:4b about 82-87% of output is thinking (`thinkingChars`/4 vs `tokensOut`).

| Tier | Corpora | Read turns | % output tokens | % thinking chars | % of billed (in+out) | % wall time | Thinking chars per turn (read / act / none) |
|---|---|---|---|---|---|---|---|
| qwen3:4b | v0.19 | 160 | 24.8 | 28.5 | 17.2 | 22.9 | 7,289 / 8,471 / 8,183 |
| qwen3:4b | all | 389 | 20.3 | 22.6 | 23.9 | 19.6 | 4,916 / 7,957 / 7,278 |
| gemma4:e4b | all | 198 | 10.5 | 16.6 | 8.1 | 18.2 | 1,027 / 1,666 / 1,387 |
| qwen3.5:latest | all | 102 | 7.7 | 9.2 | 20.9 | 10.4 | 398 / 532 / 691 |
| bonsai-2:27b | all | 133 | 23.8 | 31.2 | 48.1 | n/a | n/a |
| mimo-v2.6 | all | 899 | 17.1 | 17.8 | 42.3 | n/a | n/a |

### L2 call: KILL

- The advisor's size holds: 17-24% of qwen3:4b's spend and about 23% of its wall time sit on read-only turns.
- Read turns already think less per turn than act turns (7.3k vs 8.5k chars), so turning thinking off there can save
  at most 23-28% of qwen3:4b thinking.
- The lever exists as `leanThinking` (`packages/reasoning/src/kernel/capabilities/reason/lean-thinking.ts`). It is
  keyed on "tool-selection turn", because a turn's call class is only known after the call. It was ablated on
  2026-11-16 at −11.1 pp on both qwen3:4b and cogito:8b
  ([[2026-11-16-plan-posture-ablations/RESULTS]]).
- Ollama tiers are token-free under the lift gate, so the only upside is latency.
- **Falsifier.** A per-turn thinking *budget* that holds accuracy within noise while cutting wall time ≥ 15% would
  revive it. llm-provider has no per-turn thinking-token budget today (see `lean-thinking.ts` header).

## L5: seeded sampling (read only)

- **Provider: no.** The Ollama path builds `options` at three sites in `packages/llm-provider/src/providers/local.ts`
  (lines ~417, ~684, ~1033). Each sends `temperature`, `num_predict`, `stop`, `num_ctx`, `logprobs` and
  `top_logprobs`, and **no `seed`**. No `seed` field exists anywhere in `packages/llm-provider/src` outside
  calibration-scoring's internal LCG. `CompletionRequest` has none, so callers cannot pass one either.
- **Bench: no.** `packages/benchmarks/src/h3` has no run seed. The `lcg(seed)` in `tasks.ts:33` and
  `long-horizon-tasks.ts:26` generates task data, not sampling. Think turns run at `temperature: 0.3`.
- **Feasibility.** Small: an optional `seed` on `CompletionRequest`, threaded to the three `options` sites, plus a
  bench flag. Owner: llm-provider warden, then benchmarks.
- **Caveat.** A seed alone will not make runs replayable. The system prompt carries a `Date:` line, and the task text
  carries a per-run work dir (`.bench-run-<pid>-<random>`). Prompts differ byte-for-byte across runs, so sampling
  diverges anyway. Both would need pinning.
- **Value.** Lower variance for A/B arms (paired seeds), which directly helps the ~13 pp per-cell standard error. It is
  not a lift lever.

## Instrument notes (harness-warden's own)

- **Empty replay result.** A duplicate-guard replay is recorded as a `tool-call-end` with an empty result.
  `01M7QQZ93AWGVYJ0VC7YYSTBWP` iteration 6 logs `""`, while the model received `8 [Already done …]`. Trace readers
  cannot see what the replay showed.
- **Missing `duplicate_guard` event.** v0.19 cogito traces carry the tag in 39 runs but no
  `guard-fired duplicate_guard` event. Newer traces do emit it (135 events overall). Older corpora need the
  message-text scan used here.
- **Tally not in traces.** The kernel's act-or-answer tally (`noCallStalls`) is still not in the trace (0 of the 200 newest Cortex traces contain `noCallStalls`), so L1's
  "strict" figure is a proxy built from `llm-exchange` and `tool_call_extracted` events (same gap as noted on
  2026-11-07).
