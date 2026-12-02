---
type: research
status: complete
created: 2026-12-02
tags: [harness-report, efficiency, waste, tokens, wall-time, thinking, prefix-cache, batching, prefetch, v0.20.0]
---

# Efficiency waste census: where model calls, tokens and wall time go, per tier

**Owner:** harness-warden. **Question (owner, 2026-12-02):** v0.20 must feel smoother, faster and more effective on
every tier: no wasted iterations, no wasted tool calls, batched tool calls. Which model calls and tool calls in recent
runs did no needed work, how much do they cost per tier, and which efficiency levers are worth building?

**Method.** Zero tokens, no GPU. One script reads the recorded traces and classifies every model call (one iteration)
and every tool call. Script and outputs: [census.ts](2026-12-02-efficiency-waste-census/census.ts) (run from the repo
root), `census.txt` (every table below comes from it), `census.json`, `runs.jsonl` (one row per run: the class of
each call in order). `included-traces.txt` pins the run list, because `h3-claim-correction` was still being written.
`--refresh` re-scans everything.

## Verdict

1. **Waste is a tier problem, not a uniform one.** Waste is calls that did no needed work, plus harness overhead
   calls. Its share of model wall time:
   - cogito:8b: **65%**;
   - gemma4:e4b: 19%;
   - qwen3:4b: 17%;
   - qwen3:14b: 15%;
   - gemini-3.5-flash: 23% (n=6).

   Each tier has a different main cause, so no single lever helps every tier.
2. **cogito:8b loses half its wall time to iterations with no tool call.** That is 3.9 such calls per solved task:
   empty replies, prose, vetoed early answers, tool calls written as text, and runaways. The first iteration alone
   is a veto or a malformed call in 74 of 168 runs. The fix that exists is act-or-answer, an existing kernel
   mechanism that re-asks a no-call iteration with a tool call required (it ships opt-in). In its seeded A/B, the on
   arm cut cogito's model wall per solved task from 42.7 s to 24.7 s.
3. **On thinking tiers (qwen3), the biggest single cost is the answer-only final iteration.** On tasks graded only by
   the files the run writes, the last iteration only states what was done.
   - qwen3:14b: **19% of model wall**, mean 16.5 s per call, of which 747 of 990 output tokens are thinking.
   - qwen3:4b: 13.5% of model wall, with 1,379 of 1,520 output tokens thinking.
   - Turning thinking off on that iteration only, with tools kept, would save about **10 s per solved task on
     qwen3:14b** and 5.9 s on qwen3:4b.
   - This is the untested H-L3 variant of the rejected `leanFinalTurn`. That mechanism withheld the tools too, and
     that part caused the harm.
4. **Thinking runaways are the qwen3:4b wall sink.** 9 calls cost 75K tokens and 419 s (11.5% of its model wall).
   Stopping a runaway at 2,048 output tokens, instead of at the 7,200 cap, saves about 7 s per solved task. **A hard
   thinking cap is ruled out:** 46 productive qwen3:4b calls thought for more than 2,048 tokens, and 34 of them were
   in solved runs.
5. **Prefetching task-named inputs removes the first iteration in 43-56% of qwen3 and gemma runs** (14% on cogito).
   The ceiling is 1.8 to
   11.3 s per solved task. The floor is much lower, because the first call's thinking likely moves to the next call.
   On cogito it also covers 53 of its 59 batchable misses. A batchable miss is a read-only call whose inputs were
   known one iteration earlier.
6. **Harness-side batching (L2), prefix ordering (L3) and stale-result compaction (L9) are small on local tiers.**
   - Batchable misses are 0-3% of tool calls outside cogito.
   - The prefix breaks between consecutive calls mostly because `recall` joins the tool list after the first tool
     runs.
   - Neither L3 nor L9 has a resolvable wall effect at these prompt sizes (1-2K tokens).
7. **Instrument gaps limit the wall-time attribution.** Ollama's `load_duration`, `prompt_eval_duration` and
   `eval_duration` are not recorded. 44 tool calls never ran, and no event says why.

## Corpus

All local traces under `packages/benchmarks/benchmark-traces/`. The frontier traces are under
`2026-12-02-h3-merged-fixes/frontier/`. A run counts when it has `run-started` and `run-completed` at depth 0.

| corpus | complete runs | models |
|---|---|---|
| h3-release-head | 118 | qwen3:4b, cogito:8b |
| h3-release-head-14b | 36 | qwen3:14b |
| h3-finished-work (+ -s5000) | 60 + 5 | gemma4:e4b, cogito:8b, qwen3:14b |
| aoa-retry-seeded on / off | 110 / 109 | cogito:8b, gemma4:e4b, qwen3:14b |
| h3-claim-correction (live; 31 complete runs when pinned) | 31 | gemma4:e4b, cogito:8b, qwen3:14b |
| frontier-gemini-mcp (`mcp-auto`, `mcp-discover`) | 6 | gemini-3.5-flash |

The task mix differs by corpus. `h3-finished-work` and `h3-claim-correction` run only 4 hard tasks (rw-7,
h3-required-tools, h3-plan-only, rw-3). That is why cogito:8b solves 1 of 20 there. Read the tiers side by side with
that in mind. The frontier tier is 6 runs, so treat its rows as illustrative.

## Definitions

A **kernel think call** is an `llm-exchange` with `purpose: "think"`: one iteration of the kernel. Any other model call
is a **non-kernel call**:
- the plan-execute planner (`completeStructured`);
- a plan step (`synthesize`, "OVERALL GOAL");
- the plan final synthesis (`synthesize`, "Task:");
- terminal synthesis on a reactive run;
- `verify`.

Each kernel think call gets one class. The first match wins:

| class | rule |
|---|---|
| runaway | no call, output at the cap or a `thinking-runaway` signal, or the no-call retry right after one |
| empty | no call and no visible text |
| final-answer / answer-roundtrip | the run's last call, with no tool call. It is *answer-roundtrip* when the task is graded only on the files the run wrote (`verifiable:` graders and the frontier write log). Not counted as waste |
| malformed | no call parsed. The extractor warned, or `unresolved-tool-call-guard` fired (a call written as text) |
| veto | no call, and an answer-veto fired before the next call: exit gate block, stall or claim block, the grounding "do not finalize" redirect, or the required-tool quota |
| narration | no call and nothing vetoed it |
| refused | every call was refused by a guard or never ran |
| duplicate | every executed call repeats an earlier identical successful call |
| failed | no call did needed new work (errors, missing file, wrong language) |
| bookkeeping | the only new work was the `todo` tool. Reported, not counted as waste |
| productive | at least one call did needed new work |

**Waste** = runaway + empty + malformed + veto + narration + refused + duplicate + failed, plus the planner, terminal
synthesis and verify calls.

## 1. Waste per tier

| tier | runs | solved | model calls per solved | tokens per solved | model wall per solved | waste share of calls | of tokens | of model wall |
|---|---|---|---|---|---|---|---|---|
| cogito:8b | 168 | 67 | 14.8 | 21.3K | 39.4 s | 45.5% | 50.9% | **65.0%** |
| gemma4:e4b | 104 | 83 | 4.8 | 12.3K | 21.8 s | 23.4% | 29.6% | 18.6% |
| qwen3:14b | 139 | 92 | 4.4 | 10.6K | 90.6 s | 16.9% | 19.9% | 14.9% |
| qwen3:4b | 58 | 42 | 4.1 | 16.8K | 86.5 s | 19.1% | 18.8% | 17.4% |
| gemini-3.5-flash | 6 | 5 | 18.0 | 74.4K | 43.6 s | 13.3% | 11.4% | 23.1% |

The same calls grouped by cause. Each cell is calls per solved task, then share of model tokens, then share of model
wall.

| group | cogito:8b | gemma4:e4b | qwen3:14b | qwen3:4b | gemini-3.5-flash |
|---|---|---|---|---|---|
| no-call (narration, empty, veto, malformed, runaway) | **3.87**; 23.2%; **49.9%** | 0.23; 6.9%; 3.4% | 0.32; 11.1%; 9.8% | 0.38; 12.9%; 13.2% | 0; 0; 0 |
| bad call (refused, duplicate, failed) | 2.33; 21.7%; 5.5% | 0.64; 16.7%; 7.8% | 0.13; 1.5%; 0.9% | 0.17; 2.5%; 2.8% | 1.60; 9.3%; 13.9% |
| harness overhead (planner, terminal synthesis, verify) | 0.55; 6.0%; 9.6% | 0.27; 5.9%; 7.4% | 0.30; 7.2%; 4.1% | 0.24; 3.5%; 1.5% | 0.80; 2.0%; 9.2% |
| answer round-trip (not in waste) | 1.46; 11.9%; 8.3% | 0.94; 21.6%; 11.9% | 1.12; **28.8%; 19.2%** | 0.90; 19.8%; 13.5% | 1.20; 14.2%; 15.2% |
| bookkeeping `todo`-only (not in waste) | 0 | 0 | 0 | 0 | **4.80; 30.8%; 17.7%** |

The largest classes per tier, as share of model wall:
- **cogito:8b:** veto 13.1%, runaway 11.5%, narration 9.1%, malformed 9.1%, empty 7.1%.
- **qwen3:4b:** runaway 11.5%.
- **qwen3:14b:** narration 7.0%. These are drafting iterations on rw-2: the report is written as prose, then written
  to the file in the next call.
- **gemma4:e4b:** failed 5.3%. Most are `code-execute` given bash.

Solved runs carry less waste than failed ones on cogito (38.7% vs 56.7% of kernel tokens) and qwen3:14b (10.4% vs
23.6%). On gemma4:e4b it is the reverse (33.4% vs 11.1%): its solved rw-7 runs keep trying to run the tests after
the work is done (section 5, L7).

Where waste concentrates by task (all tiers):
- rw-7: 49.8% of kernel tokens; top class refused 19.1%.
- rw-2: 30.5%; narration 21.9%.
- rw-6: 28.7%; runaway 12.6%.
- rw-9: 26.0%; duplicate 9.7%.
- h3-todo-heavy: 22.9%; duplicate 14.0%.

ab-trap-5 reads 62.1%, but its "failed" reads are the trap working: the file is meant to be missing.

## 2. Tool calls

| tier | tool calls | needed | refused | duplicate | failed | never ran | batchable misses | calls with more than one tool call |
|---|---|---|---|---|---|---|---|---|
| cogito:8b | 608 | 66.9% | 13.0% | 9.2% | 6.4% | 4.4% | 59 (9.7%) | 6.9% |
| gemma4:e4b | 374 | 85.0% | 2.7% | 1.1% | 9.4% | 1.9% | 11 (2.9%) | 21.2% |
| qwen3:14b | 412 | 92.2% | 4.9% | 0 | 2.9% | 0 | 0 | **52.4%** |
| qwen3:4b | 152 | 90.1% | 3.3% | 2.0% | 4.6% | 0 | 3 (2.0%) | 35.1% |
| gemini-3.5-flash | 109 | 81.7% | 5.5% | 0 | 3.7% | 9.2% | 0 | 31.3% |

The plan-execute strategy also ran 30-96 tool calls per tier with no model call (its `tool_call` steps). Top causes:
- **A shell command handed to `code-execute`.** rw-7 asks for `bun test`, and no shell tool is on the surface:
  - cogito: 31 calls refused ("is a shell command") and 6 bash calls failed;
  - gemma: 15 bash calls failed and 7 refused;
  - qwen3:14b: 3 bash calls failed.

  This is the largest bad-call class. It is a mismatch between what the task asks and the tool surface, and the
  model cannot fix it.
- **Repetition refusals of `file-write`:** 21 on cogito.
- **The required-first tool gate:** it refused 20 calls on qwen3:14b. The model batched `code-execute` or
  `file-write` with the pending `file-read`. The gate is defensible, because the write cannot use the read it is
  batched with. But it taxes exactly the batching the parallel-tool hint asks for.
- **Calls that never ran, with no guard event:** 21 `code-execute` calls on cogito and 10 Notion writes on gemini.
  See Instrument gaps.

## 3. Prompt make-up and prefix stability

Mean per kernel think call, from the trace's section estimates, in tokens:

| tier | system (env, persona, goal) | task | history | tool results | standing frame + guidance | schemas | provider `tokensIn` |
|---|---|---|---|---|---|---|---|
| cogito:8b | 182 | 137 | 28 | 289 | 80 | 337 | 1,190 |
| gemma4:e4b | 213 | 133 | 25 | 358 | 73 | 286 | 1,704 |
| qwen3:14b | 205 | 126 | 21 | 224 | 70 | 326 | 1,309 |
| qwen3:4b | 196 | 117 | 16 | 168 | 76 | 311 | 1,078 |
| gemini-3.5-flash | 133 | 42 | 57 | 1,132 | 27 | 2,299 | 4,031 |

On the H3 surfaces, schemas are 17-29% of input. That is small next to the MCP case in the 2026-12-01
context-economy map.

**Prefix stability.** This is the share of each request that matches the start of the previous kernel request, in
wire order: system prompt, then tools, then messages. It is weighted by `tokensIn`.

| tier | now | volatile system text moved to the tail | plus a stable tool list | first break (pairs) | what changed in the tool list |
|---|---|---|---|---|---|
| cogito:8b | 74.0% | 74.5% | 84.1% | messages 533, tools 144, system 32 | `+recall` 124 of 144 |
| gemma4:e4b | 74.9% | 74.9% | 82.2% | messages 162, tools 76 | `+recall` 76 of 76 |
| qwen3:14b | 54.6% | 54.6% | 75.2% | tools 112, messages 83 | `+recall` 102 of 112 |
| qwen3:4b | 57.3% | 57.3% | 74.1% | tools 43, messages 44 | `+recall` 43 of 43 |
| gemini-3.5-flash | 78.6% | 78.6% | 93.6% | messages 68, tools 12 | schema or discovery changes |

The system prompt is already stable: guidance and the standing frame ride in tail messages. The prefix breaks because
the recall gate (`packages/reasoning/src/kernel/capabilities/reason/tool-surface.ts:250`, "hidden: nothing to recall
yet") adds `recall` once the first tool has run. That happens once per run, between the first and second call.

## 4. Thinking

| tier | thinking share of kernel output tokens | of all kernel tokens | runaway calls (tokens, wall) | mean thinking per call: solved / not solved runs | non-runaway calls thinking over 2,048 (in solved runs) |
|---|---|---|---|---|---|
| qwen3:4b | 81.6% | 59.4% | 9 (75.1K, 419 s) | 2,057 / 3,099 | 56 (34) |
| qwen3:14b | 78.5% | 36.1% | 1 (7.9K, 123 s) | 623 / 1,223 | 37 (9) |
| gemma4:e4b | 63.3% | 19.7% | 0 | 470 / 633 | 8 (6) |
| cogito:8b | not reported (no `thinkingChars`) | | 24 cap-hits or retries (48.2K, 318 s) | | |
| gemini-3.5-flash | not reported | | 0 | | |

Thinking tokens are estimated as output tokens minus visible text at 3.5 characters per token. Only calls that
report thinking count. Long thinking goes with failure, but that is not causal. Most long-thinking calls on qwen3
were productive. So a hard cap would cut working calls, and only the runaway is safe to cut.

## 5. Levers

The ceilings are upper bounds. Their cells overlap: L1 and L2 share reads, and L7 and L8 share final calls. Do not
add them up. Wall time is measured where whole calls are removed. Where only thinking is removed, it comes from a
fitted decode rate per tier: `ms = a + b*tokIn + c*tokOut` over kernel think calls. The fitted prefill coefficient `b`
is at or below 0 on every tier, so prefill wall at these prompt sizes is below the noise. L3 and L9 therefore have no
wall figure.

| lever | ceiling (model wall per solved; share of model wall) | tokens | confidence | home module | owner | falsifying check |
|---|---|---|---|---|---|---|
| **L1** prefetch task-named inputs before iteration 1 | qwen3:4b 11.3 s (13.1%); qwen3:14b 7.5 s (8.2%); gemma 3.6 s (16.3%); cogito 1.8 s (4.6%); gemini 0 | 1.2-11.7%. Floor if the thinking moves to call 2: qwen3:4b 16.3K of 83.0K; qwen3:14b 42.9K of 69.0K | medium. First-call wall may include model load, which prefetch would not remove. The required `file-read` coverage must count a harness read | new kernel step before the first think (reuse `unreadNamedInputs` and `FILE_TOKEN`, `packages/reasoning/src/kernel/capabilities/reason/lean-final-turn.ts:71,102`); plan-execute's model-free `tool_call` steps are the precedent | kernel-warden | live A/B on the H3 read-first tasks. Kill if calls per solved task do not drop by at least 0.5, or if accuracy falls on any tier |
| **L2** harness-side batching of independent reads | cogito 0.4 s (1.0%), 1,206 tok per solved (5.7%); others at most 0.3 s | 59 misses on cogito, 53 of them task-named (L1 covers them); 0-11 elsewhere | high that it is small | `packages/reasoning/src/kernel/capabilities/attend/context-utils.ts:82` (the hint) | kernel-warden | none needed: below the bar once L1 exists |
| **L3** stable prefix (stable tool list, recall offered from call 1) | wall not resolvable on local | newly cacheable: cogito 97.8K, qwen3:14b 67.4K, gemma 36.1K, qwen3:4b 19.8K, gemini 50.8K | high on the share; unknown value on local | `tool-surface.ts:250` (recall gate); `stableToolList` (opt-in, 2026-11-10 ablation: no lift) | kernel-warden | record Ollama `prompt_eval_duration` first. Kill on local if prefill is under 3% of call wall |
| **L4** tool schema allocator default-on | inert on H3 (286-337 schema tokens per call, 2-4 tools) | 0 here | n/a | already default `auto` on local and mid since `e4c1ea4c0`; large and frontier keep `discover` | kernel-warden / ablation-warden | see L4 below |
| **L5** stop runaways early (not a thinking cap) | qwen3:4b 7.1 s (8.2%); cogito 1.2 s (3.0%); qwen3:14b 0.9 s (1.0%) | 46.4K / 8.3K / 5.2K | medium-high. Runaways already fail and retry; this only makes the failure cheaper | `packages/reasoning/src/kernel/capabilities/reason/thinking-runaway.ts:21`, plus a stream-side stop in `packages/llm-provider/src/providers/local.ts:683-695` | kernel-warden + provider-warden | count stream stops that a later chunk would have turned into a tool call or an answer. Kill if over 10% of stops |
| **L6** deterministic replacements for overhead calls | plan-execute planner: cogito 3.7 s, gemma 1.6 s, qwen3:14b 3.8 s, qwen3:4b 1.3 s per solved. Gemini output-format re-synthesis: 4.0 s per solved (9.2%) | 3.5-7.2% | low for the planner (it *is* the strategy); medium for the re-synthesis | `packages/reasoning/src/kernel/loop/runner-output-quality-gate.ts:120` (`needsSynthesis`), `output-synthesis.ts:354` (content-completeness check) | kernel-warden | record `validationReason` on the synthesis; kill if the re-synthesized answers differ in substance from the model's |
| **L7** finish when the deliverables exist | gemma 1.6 s (7.4%), all on rw-7; cogito 0.6 s; others about 0 | gemma 212K (20.7%) | low. On rw-7 "verify tests pass" is part of the task, and the extra calls are failed test runs, because no shell exists | the shell-to-`code-execute` mismatch, not a stop rule | kernel-warden | a stop rule must not end any rw-7 run before its tests pass. Already covered by the exit gate's owed-work logic |
| **L8** answer-only final iteration with thinking off, tools kept (H-L3) | **qwen3:14b 10.0 s (11.1%)**; qwen3:4b 5.9 s (6.9%); gemma 0.6 s (2.8%); cogito and gemini 0 (no thinking) | qwen3:14b 56K; qwen3:4b 38.7K | medium. `leanFinalTurn` was rejected at -24.4pp on gemma, root-caused to its input gate and to withholding the tools. H-L3 keeps the tools | `packages/reasoning/src/kernel/capabilities/reason/lean-final-turn.ts` (trigger: `toolWorkSettled` + `unreadNamedInputs`); thinking off via the `lean-thinking.ts` request override | kernel-warden; ablation-warden for the A/B | seeded A/B on qwen3:14b, qwen3:4b and gemma4:e4b (no-harm tier). Kill if any tier loses accuracy outside noise, or if the answer turn gets vetoed more often |
| **L9** compact stale tool results | wall not resolvable | input tokens: cogito 13.1%, gemma 13.8%, gemini 27.7%, qwen3 1.4-4.0% | low value on local: those tokens sit in the cached prefix, and compaction would break it | `packages/reasoning/src/assembly/stages/compact-history.ts` | kernel-warden | not for 0.20 |
| **L10** Ollama `num_ctx` / `keep_alive` | no churn found | n/a | high | `packages/llm-provider/src/providers/local.ts:103,416,683,1032` | provider-warden | see L10 below |

Ranked by measured headroom on local tiers, but outside the lever list:

- **act-or-answer for no-call iterations** (cogito: 49.9% of wall).
  - The seeded A/B already exists. On cogito it gave +5.0pp accuracy and -16.6% billed tokens; the gate read it as
    below noise.
  - From these traces, the on arm against the off arm: tokens per solved 13.8K vs 19.9K, model wall per solved
    24.7 s vs 42.7 s, no-call iterations per run 1.39 vs 1.67.
  - The gate verdict was OPT-IN, and qwen3:14b went the wrong way on rw-2.
  - [act-or-answer seeded ablation](../Ablations/2026-12-02-act-or-answer-retry-seeded/README.md)
- **No shell for a task that asks for one** (rw-7).
  - This is the largest bad-call class on cogito and gemma.
  - It is a tool-surface decision: `shell-execute` exists only behind `.withTools({ terminal: true })`.
  - The harness already detects the shell command ("is a shell command") and refuses it. Whether to route that to a
    configured verify command is a design question for kernel-warden, not a lever sized here.
- **Frontier `todo` bookkeeping:** 4.8 `todo`-only iterations per solved task on gemini, 30.8% of tokens. n=6, so
  confirm on a larger frontier corpus before acting.

### L4: what local-tier evidence is missing

The allocator rerun ([[2026-12-01-tool-schema-allocator-ablation-rerun]], OPT-IN) led to `e4c1ea4c0`, which made
`auto` the default on local and mid. The traces here run it (`disclosure.mode: auto, source: default`). On H3's 2-4
tool surfaces it has nothing to cut. Missing before a "default everywhere" claim:
1. **Only one local model.** The rerun had qwen3:4b alone, k=5 (30 runs, `BELOW` the 18.4pp band). No cogito:8b,
   gemma4:e4b or qwen3:14b runs exist on a many-tool surface.
2. **An unexplained local drop:** `ss-mean` went from 3/5 to 0/5 on qwen3:4b (p=0.17).
3. **No local cost measure.** The Ollama tier is token-free and reports no cache count, so the +0.2% token figure
   says nothing about wall time. Wall time was not gated.
4. **Large and frontier still default to `discover`.** The paid-tier billed tokens fell -63% to -64% there, but the
   lift stayed below the band.

### L10: what the Ollama provider sends today (read only)

- **`num_ctx`** is resolved once per call by `resolveOllamaNumCtx` (`local.ts:103`). Precedence: request, then
  explicit config, then the capability's `recommendedNumCtx`, then the config default. The same value goes on the
  wire in the chat, stream and structured paths (`local.ts:430,695,1038`). Every recorded `wire-request` shows
  `numCtx 32768` for all 4 local models (1,581 calls). No reloads come from `num_ctx` churn.
- **`keep_alive`** is hard-coded `'5m'` in all three paths (`local.ts:416,683,1032`). The builder has no setting for
  the main model; `judgment.ollama.keepAlive` exists only for the judgment backend. A run that idles more than 5
  minutes (a chat channel, an approval gate) pays a model reload on its next call.
  - Lever: expose `keepAlive` on the model config. It is a builder feature, not a bench win.
- **Missing from the trace:** `load_duration`, `prompt_eval_duration` and `eval_duration` from the Ollama response.
  Without them, load, prefill and decode cannot be split. That split is the missing evidence for L1's wall floor, L3
  and L9.

## Recommendation for v0.20 (top 3)

1. **L8-H3: thinking off on the answer-only final iteration, tools kept.**
   - Biggest measured wall headroom on a capable tier: about 10 s per solved task on qwen3:14b, 5.9 s on qwen3:4b.
   - It is structural and computed (`toolWorkSettled` plus `unreadNamedInputs`, both exist). It never touches a tier
     without a thinking mode.
   - Run as one seeded ablation with gemma4:e4b as the no-harm arm. This is the variant the 2026-11-18 root cause
     ranked third. Its harm mechanism, withholding the tools, is gone by construction.
2. **L5: stop thinking runaways early.**
   - On qwen3:4b, 9 calls burn 11.5% of model wall. They already end in a failure and a thinking-off retry, so
     stopping them at about 2,048 tokens changes only the cost of a known failure.
   - The falsifier is cheap: replay the stream chunks of the recorded runaways.
3. **L1: prefetch task-named existing inputs before iteration 1.**
   - It removes a whole iteration in 43-56% of qwen3 and gemma runs. It also absorbs most of cogito's batchable misses, so L2
     needs no separate build.
   - It needs a spike first (owner rule: spike before build): a fork replay of the recorded runs with the reads
     pre-seeded, to measure the floor (does the thinking move?) before any build.

Not recommended for 0.20:
- L3 and L9: no resolvable wall gain on local.
- L4: already shipped where it applies.
- L6 planner: it is the strategy.
- L7: the real cause is the shell mismatch.
- L2: L1 covers it.

The biggest remaining lever, act-or-answer for cogito, is an owner decision on the existing OPT-IN ablation. It is
not a new build.

## Measures to gate on

Per tier, from the same script on the before and after corpora (`census.ts` run on each run directory):
- **Model wall per solved task** (primary; the owner's "feels faster");
- **Model calls per solved task**;
- **Tokens per solved task.** Billed tokens on paid tiers; raw tokens on Ollama, which is token-free;
- **Waste share of model wall**, plus the class each lever targets: answer-roundtrip wall for L8, runaway wall for
  L5, first-call removals for L1;
- **Accuracy:** no drop outside noise on any tier, with qwen3:14b as the capable no-harm tier for each lever.

## Instrument gaps

1. **Ollama timing.** `llm-exchange.response` lacks `load_duration`, `prompt_eval_duration` and `eval_duration`.
   The fitted prefill rate is at or below 0, so prefill is unmeasurable from whole-call durations. Producer:
   provider-warden (`local.ts`); trace schema: `packages/trace`.
2. **Never-ran calls with no reason.** 21 cogito `code-execute` calls and 10 gemini Notion writes appear in a model
   response with no `tool-call-end` and no guard event. No event records why they were dropped (for example an
   early stop that cut the batch).
3. **The output-format re-synthesis does not record why it ran.** `validationReason` stays inside
   `runner-output-quality-gate.ts`. 4 of 6 gemini runs re-rendered an answer that already looked like markdown.
4. **Thinking on cogito:8b is unmeasured.** It reports no `thinkingChars`.
5. **Model wall can exceed run wall** (qwen3:14b: 8,336 s against 7,613 s). Plan-execute runs plan steps
   concurrently, so wall-per-class sums are model-busy time, not elapsed time.

## Caveats

- **Class rules are heuristics over trace events.**
  - "duplicate" means an identical tool and arguments as an earlier successful call.
  - "needed" means a successful call that is not a duplicate. That is generous: it includes reads the model then
    ignored.
  - "batchable" requires every string argument to appear in the task text or in results returned before the
    previous call.
- **The answer round-trip class rests on the grader.** On tasks graded only by files, the final answer text is
  never graded. A user still reads it, so it is not counted as waste. L8 only removes its thinking.
- **First-call wall may include model load.** That is why L1's wall ceiling is an upper bound.
- **The token estimates for prompt sections come from the trace** (`tokenSource: estimate`). `tokensIn` and
  `tokensOut` are the provider's counts.
