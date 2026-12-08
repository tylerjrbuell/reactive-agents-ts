---
type: research
status: complete
created: 2026-12-08
tags: [sub-agents, background-spawn, manage-agents, usability-probe]
---

# Background spawn + manage-agents live probe (2026-12-08)

Question: with real models, does a run start sub-agents with `background: true`, await them with `manage-agents`, and answer from their results? Code under test: pinned worktree `.claude/worktrees/bench-6748186f2` at `6748186f2` (commits `1703fdb3f` tool contract, `0c435a8f0` runtime wiring). Instrument: `packages/benchmarks/src/background-spawn-probe.ts` (new; fixtures copied from `subagent-charter-ablation.ts`).

## Decision rule (written BEFORE any measured run)

Usability probe, not an A/B: no lift claim, no `rax eval gate`.

Task (one prompt, fixed): "Research two topics, tidal energy and kelp farming, using the lookup-notes tool. Run one background sub-agent per topic so they work in parallel, collect their results when they finish, then answer with the key facts of both topics." The prompt asks for background children but names neither `background` nor `manage-agents`; the model must pick the arguments and tools. Tools offered: `lookup-notes` (inherited by children), `spawn-agent`, `spawn-agents`, `manage-agents`. No write tool. Temperature 0.7, unseeded, reactive strategy, max 14 iterations, 300 s run timeout.

Per run, from the trace (root run only):
1. `usedBackground`: a root `spawn-agent` / `spawn-agents` call has `background: true` (top level or per task).
2. `awaited`: a root `manage-agents` call with `action: "await"` finished ok before the run ended.
3. `bothFacts`: the final answer holds all four sentinel values (531, 82, 47, 3.9).
4. `manageErrors`: root `manage-agents` calls with `ok: false` (count).
5. `correct` = 1 and 2 and 3 and the run did not error or time out. "Answered before await" = a run with `bothFacts` but no awaited call, or a final answer with no await; both count as not correct and are listed.

Pass: capable tier (`claude-haiku-5-5`) at least 8 of 10 runs `correct`. Weaker tiers (`cogito:14b`, `qwen3:latest`): no pass bar; report counts and classify failures as harness-fixable (tool description, error text) or model limit. n = 10 per tier, Bernoulli SE about 13-16pp: a result is a usability read, not a rate estimate. Grader and prompt are frozen once the first measured run starts; instrument faults found in a smoke run are disclosed and not counted.

Spend cap: USD 2 on haiku. Ollama: no other client running at start.

## Results

Raw per-run records and traces: scratchpad `bg/{qwen3,cogito,haiku,haiku-v2}.jsonl` and `bg/traces*` (not committed; the tables below are the durable copy). A smoke run (qwen3, 1 rep) validated the instrument and is not counted. Host: NVML mismatch unchanged; Ollama had no other loaded model.

### Pass 1 (frozen rule, as pre-registered), n = 10 per tier

| tier | correct | background spawn honored | awaited | final answer has all 4 facts | `manage-agents` errors |
|---|---|---|---|---|---|
| claude-haiku-5-5 | 5/10 | 10/10 | 5/10 | 8/10 | 0 |
| cogito:14b | 5/10 | 6/10 | 5/10 | 9/10 | 0 |
| qwen3:latest | 3/10 | 10/10 | 3/10 | 4/10 | 0 |

By the pre-registered bar the capable tier FAILS (5/10 against 8/10). That reading is confounded by an instrument fault, below.

Instrument fault found after pass 1 (disclosed; pass 1 kept as the frozen result): the fixture tool `lookup-notes` was not declared read-only. Haiku chose `access: "read-only"` on 8/10 spawns of its own accord, and the harness correctly refused to give a read-only child a tool not declared read-only ("Sub-agent not started: ... Read-only sub-agent: not given lookup-notes (not declared read-only)"). All 5 haiku failures (reps 0, 2, 3, 5, 7) are this refusal and no child ran. 3 of them (2, 5, 7) then ran `lookup-notes` themselves and answered correctly; reps 0 and 3 answered "I couldn't retrieve any research" (honest, but not correct use). A real tool that reads would be declared read-only (`mutatesExternalState: false`), so this is a fixture fault, not a harness or model fault.

### Pass 2 (haiku only, fixture v2: `lookup-notes` declared read-only), n = 10

Same prompt, grader, rule. Run after seeing pass 1, so it is a disclosed secondary, not a replacement.

| tier | correct | background spawn honored | awaited | all 4 facts | `manage-agents` errors |
|---|---|---|---|---|---|
| claude-haiku-5-5 (v2) | 9/10 | 9/10 | 9/10 | 10/10 | 0 |

Haiku passes the bar on the fixed fixture (9/10 against 8/10; SE about 10pp, so a pass of the bar, not a rate). Local tiers were not re-run: the fault touched 1 of 20 local runs (cogito rep 4, `access: "read-only"`, answered "lookup-notes is not available"), and the local failure modes below are unrelated to it. Counting that run as a v2 pass would lift cogito to at most 6/10.

Grader correction (disclosed): pass 1 and 2 counted a top-level `background: true` on `spawn-agents` as background use. The harness honors `background` per task on that tool only. Recounted from the args with the per-task rule: no pass-1 run changes (the flag was never top-level there); pass 2 rep 3 sent a top-level flag, got a blocking spawn, and was already not `correct` (no await). `background-spawn-probe.ts` now uses the per-task rule for new runs.

### Failure modes by tier

- haiku (pass 1): all 5 failures are the read-only fixture refusal above. Pass 2: 1 failure, rep 3: top-level `background: true` on `spawn-agents`, silently ignored, so the batch ran blocking; the model answered correctly from it but never used `manage-agents`.
- cogito:14b: 4/10 runs did not request background at all (a blocking `spawn-agents`, facts correct); 1 run read-only refusal. 5/10 used it correctly (await called once or twice, answer carries the facts). Model limit (it ignored the instruction and the per-task `background` field).
- qwen3:latest: 10/10 started background children, but 6 of them answered without awaiting. In 5 of those 6 the final answer carried none of the notes: it invented generic facts (rep 0: "Current global capacity is ~2.5 GW ...", "The research sub-agents have completed their tasks") from a spawn result that says `status: running`. Rep 3 skipped await and ran `lookup-notes` itself (facts right). The 3 `correct` runs awaited 1 to 3 times. In rep 0 the children had produced no tool call when the run ended: the run finished while its background children were still running.
- `manage-agents` returned an error in 0 of 40 runs. The one tool is usable: when a model reached it, it used `await` correctly (no `list`/`steer`/`stop` needed on this task; one haiku run called `list` first).

### Three clearest failure traces

1. qwen3:latest rep 0 (`traces/qwen3_latest-0`): spawn-agents with `background: true` per task, tool result `[{"childId":"...tidal-energy-research-27b30c36","name":"tidal-energy-research","status":"running"}, ...]`, then no `manage-agents` call; final answer "The research sub-agents have completed their tasks. Here are the key facts: ... Current global capacity is ~2.5 GW" (none of the 4 sentinel facts). Run status `success`.
2. claude-haiku-5-5 pass 1 rep 0 (`traces/claude_haiku_5_5-0`): two `spawn-agent` calls with `background: true, access: "read-only"`; result "Sub-agent not started: none of the requested tools can be used. Read-only sub-agent: not given lookup-notes (not declared read-only)." Final answer: "Both background sub-agents failed to start. I had set them to read-only access ... I can retry the two sub-agents without the read-only restriction". The harness text was accurate and the model reported it; the cause was the fixture.
3. claude-haiku-5-5 pass 2 rep 3 (`traces-v2/claude_haiku_5_5-3`): `spawn-agents {"background": true, "tasks": [{name, role, instructions, task}, ...]}`: no per-task flag, so the batch blocked until both children finished (tool-call-end at 4.3 s after the children's run-completed), then a correct answer with no `manage-agents` call.

### Classification and findings for the owning warden (not edited here)

Harness-fixable:
1. A run can finish while its background children are still running and un-awaited (qwen3 6/10). A deterministic rail is cheaper than hoping the model awaits: at the exit gate, if background children are running and no `await` has returned them, hold the final answer once with a pending-guidance line ("children X, Y still running: await them or stop them"). Candidate home: the shared finalize path, per the termination rule (AGENTS.md pitfall 12), not per strategy. Owner to decide; it is a new mechanism, so it needs the ablation bar (ablation-warden) before default-on. A zero-token spike first: count runs ending with running children in existing traces (here qwen3: 6/10 answered without awaiting; the same count for other tiers was not measured).
2. Background spawn result text: `{childId, name, status: "running"}` carries no next step. Adding one line to the result ("Running. Use manage-agents await to collect the result before answering.") is a tool-result text change in `packages/runtime/src/builder/build-effect/background-spawn.ts` (shape at `packages/tools/src/adapters/manage-agents-tool.ts` `BackgroundSpawnResult`). Untested; it would address the qwen3 mode only if the model reads the result, so measure it.
3. `spawn-agents` silently ignores a top-level `background`. Accept it as a default for tasks, or name it in the result ("background is a per-task field; this batch ran blocking"). Anchor: `packages/runtime/src/builder/build-effect/spawn-handlers.ts:243` (`wantsBackground` reads the per-task flag only); schema text `packages/tools/src/adapters/agent-tool-adapter.ts:749`.
4. Batch `spawn-agents` returns `ok: true` for the tool call when every child failed to start (cogito rep 4, haiku read-only runs), with the per-child failure only in the payload. Minor; consistent with partial-failure design, mention for a mixed-result reader.

Model limit: cogito's 4/10 non-background runs (the instruction and the schema were available); qwen3's fabrication from a "running" spawn result is partly the model, partly finding 1.

Not a harness fault: the read-only refusal; its text names the tool and the reason.

### Limits

n = 10 per tier, one prompt that tells the model to use background children, one fixture shape (two children, two short notes each), temperature 0.7 unseeded. The prompt asks for background; it does not test whether a model chooses background unprompted. Tool `steer` and `stop` were not exercised. Haiku spend: 20 runs, about 116k and 104k total root-run tokens per 10-run pass (trace sums; billing not read), well under the USD 2 cap. Run status was `success` for all 40 pass-1 runs and all 10 pass-2 runs, including the 22 not-correct ones: the run status alone does not show these failures.
