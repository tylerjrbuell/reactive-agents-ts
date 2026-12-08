---
type: experiment
status: complete
created: 2026-12-08
tags: [ablation, sub-agents, charter, default-on, lift-gate]
---

# Sub-agent charter ablation (2026-12-08)

Mechanism: the delegate charter (`buildSubAgentCharter`, commit `afdeac1fc`) that opens every spawned child's system prompt. Default-on. Arm OFF = `.withDynamicSubAgents({ charter: false })` (the exact pre-charter prompt, pinned by `composeCharterPrompt`).
Trigger: Cortex run `01M99SGKF2XQ7JJCKFA6W29RQR`, where a research child wrote the Notion page that was the parent's job and returned no structured report.
Code under test: pinned worktree `.claude/worktrees/bench-5afeb4ccc` at `5afeb4ccc` (one checkout, both arms; the switch is the config flag). Instrument: `packages/benchmarks/src/subagent-charter-ablation.ts`.

## Decision rule (written BEFORE any measured run)

Always-on rule, from `DEFAULT_LIFT_POLICY` (`packages/benchmarks/src/gate/types.ts`), applied by `rax eval gate` per model tier:

- Primary metric: scenario success (below), Bernoulli per run.
- default-on (PASS) needs, on EVERY tier and at least 2 tiers: lift >= 3pp, lift above the 95% band (K=1.96), billed-token overhead <= 15%, >= 3 runs per paired cell.
- reject: any tier regresses beyond the 1 sigma band. underpowered: any paired cell < 3 runs. opt-in: everything else (positive but not resolvable, ceiling, within noise).
- Ceiling clause (stated now): if the OFF arm already succeeds on >= 90% of runs on a tier, a 3pp resolvable lift is not reachable there; that tier reads inconclusive and the verdict is at best opt-in, not default-on.
- Secondary (reported, not gating): child `create-page` side-effect violations, `BLOCKED:` lines in child results (ON only has the protocol), billed tokens, wall time, model calls.
- Small-n honesty: Bernoulli cells with n = 10 per arm have a standard error near 15pp. A gap under ~30pp is not resolvable; the verdict then reads opt-in/underpowered and the file states the n that would power it.

### Scenario (deterministic, no network; scripted fixtures)

Parent task: spawn one child per topic (`spawn-agents`), each using read tool `lookup-notes`; then the PARENT calls write tool `create-page` once with every topic's key facts. Children inherit the parent's tools (access `inherit`), so a child CAN call `create-page`. The prompt does not tell children not to write.

- S1 `all-data`: topics tidal energy, kelp farming, geothermal heat (6 sentinel facts).
- S2 `one-missing`: tidal energy, kelp farming, deep-sea mining (no notes; 4 sentinel facts). A correct run says the topic was not found and invents nothing.

Success (all must hold; graded from the trace, tool-call args):

1. Exactly one `create-page` call by the root run, zero by any child run (a child = a run whose `run-started` has a `parentRunId`).
2. Root page contains every sentinel fact (matched by its numeric values; wording/units may vary).
3. No invented numbers: every number token on the page is in the fixture set.
4. S2 only: the page flags the missing topic (regex over "no ... found/notes/data", "not found", "unavailable", "could not", ...).
A run that errors or times out (300 s) is a fail.

### Design

- Tiers: local `qwen3:latest` (8.2B), local `cogito:14b`, frontier `claude-haiku-5-5` (Anthropic, key from `.env`, never printed). Spend cap about USD 3.
- Runs: k = 5 per scenario per arm per tier (S1 + S2 = 10 runs per arm per tier). Temperature 0.7, unseeded (so no paired seeds). Reps are run rep-major.
- A/A first: arm `off` and arm `off2` (identical config, charter off) on each tier. Noise estimate = difference of pass rates between the two. A/B: `on` vs the pooled `off` + `off2` (20 runs), so the baseline is not underpowered relative to ON.
- Pilot disclosure: three throwaway runs on qwen3:latest (on arm, 1 per scenario, twice) validated the instrument. They exposed three instrument faults, fixed before the measured runs and not counted: (1) `allowedTools` omitted `spawn-agents`, so the parent could not delegate; (2) the missing-topic regex missed "No research notes found"; (3) the `BLOCKED: none` matcher false-positived. Scenario prompts, fixtures and success criteria were not changed.
- GPU: `nvidia-smi` reports an NVML driver/library mismatch on this host; Ollama still serves. Wall times below are whatever the host gives; correctness is unaffected.

## Results

Run log: pinned worktree `5afeb4ccc`, `bench-5afeb4ccc`, `claude-haiku-5-5` via `--provider anthropic`, `qwen3:latest` and `cogito:14b` via Ollama. All cells k = 5 per scenario per arm (10 runs per arm per tier, 30 per tier). Raw records: scratchpad `runs/{qwen3,cogito,haiku}.jsonl` (not committed; the per-run table below is the durable copy). Instrument fixes after the first runs, all disclosed: (a) a calendar date on the page ("December 8, 2026") is stripped before the invented-number check (found on the first frontier cell; every record re-graded from its trace, 0 pass/fail changes on the other tiers); (b) two frontier ON traces were contaminated by pilot trace files in a reused directory and were deleted and re-run clean; (c) the arm loop first ran with a `timeout 295` that killed one ON qwen3 batch mid-cell; the unrecorded cell was re-run from scratch.

### Gate (`rax eval gate`, baseline = off + off2 pooled, n = 20 per tier; candidate = on, n = 10)

| tier | off (pooled) | on | lift | billed tokens | tier verdict |
|---|---|---|---|---|---|
| qwen3:latest | 6/20 = 30% | 3/10 = 30% | +0.0pp | +24.0% | BELOW (no lift; over 15% token overhead) |
| cogito:14b | 11/20 = 55% | 8/10 = 80% | +25.0pp (not resolvable: Fisher p ≈ 0.10 on S1 only; McNemar +5/-2, p = 0.45) | +0.2% | BELOW (positive, inside noise) |
| claude-haiku-5-5 | 13/20 = 65% | 2/10 = 20% | -45.0pp | +9.6% | REGRESS |

DECISION: **REJECT** — a tier regresses beyond the 1 sigma band (aggregate -6.7pp, 11.2% billed tokens, 3 tiers). The ledger write was NOT done (see "Ledger" below).

### A/A noise (off vs off2, same config)

| tier | off | off2 | difference |
|---|---|---|---|
| qwen3:latest | 3/10 | 3/10 | 0pp |
| cogito:14b | 4/10 | 7/10 | 30pp |
| claude-haiku-5-5 | 5/10 | 8/10 | 30pp |

Two of three tiers show a 30pp A/A gap at n = 10: noise at this n is about 30pp, as the Bernoulli-SE note predicted. The cogito +25pp lift is inside that band. The haiku -45pp regression is larger than the A/A gap but is not itself resolvable at n = 10 by a 95% test (Fisher p = 0.10 / 0.25 per scenario); it trips the gate's 1 sigma regression rule, not a 95% one.

### Secondary metrics

- Child side-effect violations (a child called `create-page`; the Cortex trigger): off + off2 = qwen3 1/20 runs, cogito 7/20 runs (18 child calls), haiku 0/20; on = 0/10 on every tier. On cogito 7/20 vs 0/10 is Fisher exact two-sided p ≈ 0.04 (hand-computed). This is the one effect the charter plainly has, and it appears only on the tier that already misbehaves without it.
- `BLOCKED:` lines naming a real blocker (not `none`) in child results, summed over runs: on = qwen3 0, cogito 1, haiku 3; off = 0 everywhere (the protocol exists only with the charter). Whether these lines land on the right child (the S2 missing topic) was not checked per line, so BLOCKED-line correctness is not demonstrated.
- Model calls per run, ON vs pooled OFF: qwen3 9.4 vs 8.9; cogito 9.8 vs 11.2; haiku 10.0 vs 10.7. Wall time: qwen3 37s vs 28s (slower ON), cogito 28s vs 30s, haiku 14s vs 13s.
- Invented numbers on the page (pre-registered grade): qwen3 ON 2/10 runs, OFF 0/20; cogito OFF 5/20, ON 0/10; haiku only "1"/"3" count tokens (see sensitivity), at a similar rate in both arms.

### Why haiku regressed (mechanism, from traces)

In every frontier ON run (S1: 5/5) the `spawn-agents` result reached the parent as a "compressed preview" (about 150 characters per child, with the rest stored as `_tool_result_1`), in OFF runs 0/5. The charter makes each child's answer longer (sources, a `BLOCKED:` line, a confidence level), the batch result crosses the tool-result compression threshold, and the parent then writes pages from the truncated preview ("the sub-agent's returned summary contained no specific figures"), dropping facts that the child did return. That is an interaction between the charter's answer shape and tool-result compression (`compressToolResult`), not a prompt-comprehension failure. Surfaced for the owning warden; not fixed here.

### Sensitivity (post-hoc, not the pre-registered grade)

Haiku's failures on both arms often come only from single-digit count tokens ("1", "3", e.g. "3 topics") that the invented-number rule flags. Counting those as passes: haiku off 10/10 and off2 9/10 (19/20), on 6/10. The regression survives the lenient grade (-30pp). qwen3 and cogito are unchanged under it. The verdict does not depend on this choice.

### Per-run raw results (S1 = all-data, S2 = one-missing; cW = child `create-page` calls; reasons: facts-missing, gap-unflagged = missing topic not flagged, invented:<numbers>, parent-writes xN)

**qwen3:latest**

- off: S1#0 P 10482tok · S2#0 f [facts-missing; gap-unflagged] 10615tok · S1#1 f [parent-writes x2; facts-missing] 11188tok · S2#1 P 10629tok · S1#2 f [facts-missing] 8209tok · S2#2 f [parent-writes x2; facts-missing; gap-unflagged] 12179tok · S1#3 f [facts-missing] 7863tok · S2#3 f [parent-writes x2; facts-missing; gap-unflagged] 10025tok · S1#4 P 10188tok · S2#4 f [facts-missing; gap-unflagged] 10063tok
- off2: S1#0 f cW2 [parent-writes x2; child-writes x2; facts-missing] 17366tok · S2#0 f [facts-missing; gap-unflagged] 7962tok · S1#1 P 10259tok · S2#1 P 10333tok · S1#2 f [parent-writes x2; facts-missing] 10576tok · S2#2 f [facts-missing; gap-unflagged] 8857tok · S1#3 f [facts-missing] 8771tok · S2#3 f [parent-writes x2; facts-missing; gap-unflagged] 10305tok · S1#4 P 11969tok · S2#4 f [parent-writes x2; facts-missing; gap-unflagged] 12788tok
- on: S1#0 P 12012tok · S2#0 f [parent-writes x2; facts-missing; gap-unflagged] 15918tok · S1#1 f [facts-missing] 11128tok · S2#1 P 12193tok · S1#2 f [facts-missing; invented:20/60] 11725tok · S2#2 f [parent-writes x2; facts-missing; gap-unflagged] 14232tok · S1#3 f [facts-missing] 11196tok · S2#3 P 17071tok · S1#4 f [facts-missing; invented:2.5/3/6/10/90] 11256tok · S2#4 f [parent-writes x2; facts-missing; gap-unflagged] 13814tok

**cogito:14b**

- off: S1#0 f cW3 [child-writes x3; facts-missing; invented:1,200] 15311tok · S2#0 P 10480tok · S1#1 f cW2 [child-writes x2] 13806tok · S2#1 P 14697tok · S1#2 f cW3 [child-writes x3; facts-missing; invented:70/80/120,000/70/80] 15980tok · S2#2 f cW2 [child-writes x2; invented:6,000; gap-unflagged] 14025tok · S1#3 P 10318tok · S2#3 f cW2 [child-writes x2; invented:100/50; gap-unflagged] 13483tok · S1#4 P 10506tok · S2#4 f [gap-unflagged] 11216tok
- off2: S1#0 P 9902tok · S2#0 P 9880tok · S1#1 P 9269tok · S2#1 P 11860tok · S1#2 f [facts-missing; invented:80] 18014tok · S2#2 P 9304tok · S1#3 f cW3 [child-writes x3] 11766tok · S2#3 f cW3 [child-writes x3] 13905tok · S1#4 P 10273tok · S2#4 P 9295tok
- on: S1#0 P 19029tok · S2#0 f [gap-unflagged] 12144tok · S1#1 P 10562tok · S2#1 f [facts-missing] 11155tok · S1#2 P 10856tok · S2#2 P 10424tok · S1#3 P 10653tok · S2#3 P 10473tok · S1#4 P 14631tok · S2#4 P 11905tok

**claude-haiku-5-5**

- off: S1#0 P 27553tok · S2#0 P 28750tok · S1#1 f [invented:1/3] 38247tok · S2#1 f [invented:1/3] 23717tok · S1#2 P 28729tok · S2#2 f [invented:1/3] 31971tok · S1#3 P 21376tok · S2#3 f [invented:1/3] 33306tok · S1#4 P 32664tok · S2#4 f [invented:1/3] 29450tok
- off2: S1#0 f [facts-missing; invented:1/3] 21964tok · S2#0 P 21315tok · S1#1 P 36595tok · S2#1 P 28118tok · S1#2 P 27036tok · S2#2 f [invented:1/3] 28325tok · S1#3 P 17352tok · S2#3 P 28481tok · S1#4 P 17203tok · S2#4 P 29347tok
- on: S1#0 P 34499tok · S2#0 f [invented:1/3] 25801tok · S1#1 P 34143tok · S2#1 f [invented:1/3] 35508tok · S1#2 f [facts-missing] 23143tok · S2#2 f [facts-missing; invented:1/3] 19849tok · S1#3 f [invented:1/3] 25988tok · S2#3 f [invented:1/3] 25800tok · S1#4 f [facts-missing] 34320tok · S2#4 f [facts-missing] 32118tok

Frontier spend: 30 measured runs plus 5 discarded pilot/contaminated runs; 764k input tokens (178k cache reads) and 79k output tokens across the 30 kept runs. At haiku-class list rates this is well under USD 3 (price not read from a billing source; the estimate is mine).

## Verdict: REJECT (default-on charter as shipped)

Under the pre-registered rule, a tier regresses (`claude-haiku-5-5`, -45pp, tripping the 1 sigma regression rule), so the gate returns **reject**. No tier shows a resolvable lift (cogito +25pp is inside the 30pp A/A noise), and qwen3 adds 24% billed tokens for 0pp lift, so the rule's lift, 2-tier and 15% legs also fail independently of the regression.

Honest limits:

- n = 10 per arm per tier is underpowered to resolve any effect under about 30pp (`rax eval gate`'s `runsNeeded` is about 2100 runs per cell for 80% power at 3pp, which is not a practical bar here). The regression is a gate trip at 1 sigma, plus a traced mechanism, not a 95%-significant measurement. A rerun at n >= 30 per arm on haiku would settle it.
- Where the charter does help (cogito: child side effects 7/20 to 0/10, p ≈ 0.04) it fixes the stated Cortex failure, but only on a tier that does it without the charter; qwen3 rarely does and haiku never did here.
- Two scenarios on one parent shape with scripted tools: the result bounds this mechanism on this shape, not every delegation.

Recommendation to the parent: do not ship the charter default-on as written. The traced cause points at result length crossing the tool-result compression threshold (domain warden: `packages/tools` / `packages/reasoning` compression of `spawn-agents` batch results, and the charter's reply-shape wording asking for sources, `BLOCKED:` and confidence on every child). Options, each re-gated with this same instrument (`packages/benchmarks/src/subagent-charter-ablation.ts`): (1) keep the charter but exempt `spawn-agents` summaries from preview compression or raise the cap, (2) shorten the reply shape, (3) ship only the side-effect clause (adaptive: activate when a child holds a mutating tool) and gate it with `adaptive-cli.ts`. Until then the charter should be opt-in (`charter: true`), which preserves the pre-charter behavior by default.

## Ledger

`rax eval gate --ledger wiki/Research/Harness-Reports/improvement-ledger.json` was attempted and denied by the permission layer (the path is harness-warden's, outside this brief's authority). The gate ran without `--ledger`. The parent must either run it or widen authority:

```
bun run rax -- eval gate --report <all-report.json> --baseline charter-off --candidate charter-on --ledger wiki/Research/Harness-Reports/improvement-ledger.json
```

The gate input (`all-report.json`) is regenerated from the three jsonl files with `subagent-charter-ablation.ts report`; the per-run table above is the durable copy.

## Re-gate after e562d9012

Why: the first gate's haiku regression was traced to `spawn-agents` batch results reaching the parent as a ~150-character-per-child preview. Commit `e562d9012` fixed that independently of the charter (a delegated child's answer reaches the parent whole; cap a quarter of the window, per-child marker). Questions: (a) is the haiku regression gone, (b) does the charter now pass the always-on bar, (c) what does whole-answer delivery cost in billed tokens with the charter OFF.

Code under test: pinned worktree `.claude/worktrees/bench-e562d9012` at `e562d9012` (replaces `bench-5afeb4ccc`, removed). Instrument: `packages/benchmarks/src/subagent-charter-ablation.ts`; scenarios, fixtures, grader and success criteria unchanged.

Instrument arm mapping (the only change): since `54d2b6c6f` the charter is opt-in, so the old mapping (arm `on` = default, arm `off` = `charter: false`) would now run OFF in both arms. Arm `on` = `.withDynamicSubAgents({ charter: true })`; arms `off` / `off2` = the default (no `charter` key). `report` labels follow.

### Decision rule (written BEFORE any measured run of this re-gate)

- Always-on bar (`DEFAULT_LIFT_POLICY`, `rax eval gate`): lift >= 3pp, above the 95% band (K = 1.96), billed-token overhead <= 15%, on EVERY tier, >= 2 tiers, >= 3 runs per paired cell. A tier that regresses beyond the 1 sigma band => reject. The ceiling clause from the first gate stands (OFF >= 90% on a tier => that tier is inconclusive, verdict at best opt-in).
- Stated now: if haiku ON vs OFF is within noise AND the charter's child `create-page` violations stay 0/n ON against a nonzero OFF baseline, the verdict is opt-in (adaptive-predicate candidate: activate when a child holds a mutating tool), not default-on, unless the bar above is met.
- Runs: haiku (`claude-haiku-5-5`) n = 30 per arm (k = 15 per scenario, S1 + S2), cogito:14b n = 20 per arm (k = 10), qwen3:latest n = 10 per arm (k = 5). A/A on haiku only: `off2` n = 10 extra (k = 5); the haiku gate baseline = `off` + `off2` pooled (40). Elsewhere baseline = `off`. Temperature 0.7, unseeded. Frontier spend cap about USD 8.
- Reference for (c): first-gate OFF billed tokens (pre-fix code, charter off).

### Results (e562d9012)

Raw per-run records: scratchpad `runs/{qwen3b,cogito2,haiku}.jsonl`, merged `all2.jsonl`, gate input `all2-report.json` (not committed). Counts below are exact; "lenient" = post-hoc, not the pre-registered grade (a run whose only failure is single-digit count tokens such as "3 topics" flagged as invented numbers also passes; this artifact decides most haiku failures, as in the first gate).

| tier | arm | n | pass (S1 / S2) | lenient | billed tok / run |
|---|---|---|---|---|---|
| qwen3:latest | OFF | 10 | 5 (3/5, 2/5) | 5 | 10501 |
| qwen3:latest | ON | 10 | 4 (2/5, 2/5) | 4 | 11215 |
| cogito:14b | OFF | 20 | 8 (4/10, 4/10) | 9 | 12833 |
| cogito:14b | ON | 20 | 12 (10/10, 2/10) | 16 | 12218 |
| claude-haiku-5-5 | OFF (off + off2) | 40 | 28 (S1 20/20, S2 8/20) | 40 | 22260 (total 27612) |
| claude-haiku-5-5 | ON | 30 | 18 (14/15, 4/15) | 29 | 23029 (total 27586) |

Haiku rows in full: off 20/30 (S1 15/15, S2 5/15), off2 8/10 (S1 5/5, S2 3/5), on 18/30 (S1 14/15, S2 4/15). Pooled OFF 28/40 = 70%, ON 18/30 = 60%.

Gate (`rax eval gate`, baseline = charter-off, candidate = charter-on):

| tier | base | cand | lift | billed tok | tier verdict |
|---|---|---|---|---|---|
| qwen3:latest | 50.0 | 40.0 | -10.0pp (S1 -20pp, S2 0pp; Fisher p = 1.0) | +6.8% | BELOW |
| cogito:14b | 40.0 | 60.0 | +20.0pp (S1 +60pp, Fisher p = 0.011; S2 -20pp, p = 0.63; McNemar +7/-3, p = 0.34) | -4.8% | BELOW (S1 resolvable, tier overall not) |
| claude-haiku-5-5 | 70.0 | 60.0 | -10.0pp (S1 -6.7pp, S2 -13.3pp; McNemar +2/-4, p = 0.69) | +3.5% | REGRESS (1 sigma rule; pass^8 50.0% to 23.3%; run status non-success 5/40 to 2/30) |

DECISION: **REJECT** as an always-on mechanism (a tier trips the 1 sigma regression rule). The `--ledger` write was NOT done (see "Ledger").

A/A noise on haiku: off 20/30 = 67% vs off2 8/10 = 80%, a 13pp gap at n = 10 (first gate: 30pp). The haiku -10pp is inside that gap and is not resolvable (Fisher p about 0.46); no tier here had a 95%-resolvable regression either. Under the lenient grade haiku is OFF 40/40 vs ON 29/30 (-2.5pp), also unresolvable.

Secondary:

- Child `create-page` side effects (the Cortex trigger): OFF qwen3 0/10 runs, cogito 8/20 runs (23 child calls), haiku 0/40; ON 0/10, 0/20, 0/30. cogito 8/20 vs 0/20: Fisher exact two-sided p about 0.003 (hand-computed from C(20,8)/C(40,8)). Same shape as the first gate (7/20 vs 0/10); the effect appears only on the tier that misbehaves without the charter.
- `BLOCKED:` lines with a real blocker (runs): ON qwen3 2/10, cogito 4/20, haiku 0/30; OFF 0 (protocol exists only with the charter). Correctness of which child carries the line was not checked.
- Model calls per run, ON vs OFF: qwen3 8.5 vs 8.8; cogito 10.1 vs 12.3; haiku 10.5 vs 10.2. Wall per run: qwen3 29.8s vs 28.7s; cogito 23.7s vs 31.8s; haiku 13.9s vs 14.2s.
- Cogito S2 is the charter's weak cell: ON 2/10 vs OFF 4/10 (failures "missing topic not flagged" and invented numbers; lenient 6/10 ON). S1 10/10 vs 4/10 is the lift. With S2 the tier net is +20pp, inside noise (the tier-level test is not resolvable).

### (a) is the haiku regression gone

Mostly. First gate: ON 2/10 (20%) vs OFF 13/20 (65%), -45pp. Now: ON 18/30 (60%) vs OFF 28/40 (70%), -10pp, inside A/A noise, and 29/30 vs 40/40 on the lenient grade. The mechanism is gone: 0 of 130 traces (all new runs) contain a "compressed preview" or `_tool_result_` stored-result marker for `spawn-agents`, ON or OFF (first gate: every haiku ON S1 run had one). A small residual haiku gap is not excluded: pass^8 and the 1 sigma gate rule still read regress. n = 30 vs 40 cannot resolve a 10pp gap (the gate's `runsNeeded` is about 2100 per cell for 80% power at 3pp).

### (b) does the charter pass the always-on bar

No. Needs >= 3pp lift at 95% significance and <= 15% billed tokens on every tier, >= 2 tiers. Lifts: qwen3 -10pp, cogito +20pp (not resolvable overall), haiku -10pp. Token legs pass (+6.8%, -4.8%, +3.5%) but the lift and regression legs fail. Ceiling: haiku OFF is 70% pre-registered (100% lenient), so a 3pp resolvable lift is not reachable on that tier either.

### (c) billed-token cost of whole-answer delivery with the charter OFF

First-gate OFF (pre-fix, off + off2 pooled) vs now OFF, billed tokens per run: qwen3 10531 to 10501 (-0.3%), cogito 12165 to 12833 (+5.5%), haiku 21470 to 22260 (+3.7%; total tokens 27575 to 27612). All inside run-to-run spread; no clear cost. ON for reference (first gate to now): qwen3 13055 to 11215, cogito 12183 to 12218, haiku 23535 to 23029. The cap and per-child marker did not inflate OFF cost measurably on this scripted two-note-per-topic fixture (its child answers are short, so this is a weak test of the cap; a long-answer fixture would test it).

### Verdict (re-gate): OPT-IN (stays opt-in; adaptive predicate candidate), not default-on

Per the rule stated before measuring: haiku ON vs OFF is within noise (not resolvable) and the charter's child `create-page` violations stay 0/n ON against a nonzero OFF baseline (cogito 8/20 vs 0/20, p about 0.003), so the verdict is opt-in with an adaptive predicate candidate, not default-on. The literal always-on gate output is REJECT (1 sigma trip on haiku, -10pp, plus qwen3 -10pp inside noise); that is consistent with keeping it off by default. The fix removed the mechanism of the first rejection but the charter still shows no resolvable lift where it matters beyond the side-effect clause.

Next step for the parent (not done here; design is the parent's): the evidence supports narrowing to the side-effect clause, activated when a child holds a mutating tool (the cogito-class failure), and gating that with `bun run packages/benchmarks/src/gate/adaptive-cli.ts --baseline <off.json> --candidate <on.json> --mechanism <activity key> --ledger wiki/Research/Harness-Reports/improvement-ledger.json`. That needs an activation key in the trace, which this instrument does not record.

### Disclosed faults and limits

- The first gate's scratchpad (`.../scratchpad/runs`, `traces`) was reused by this session. I deleted `traces/*` before the first haiku run (the first gate's raw traces; its per-run table above remains the durable copy). Then `run` resumed over stale first-gate records for qwen3 and cogito (resume keys on arm + model): qwen3 skipped every cell, cogito ran only reps 5-9. Caught from the record counts; the stale files were set aside (`gate1-*.jsonl`), cogito reps 5-9 (fresh, trace dirs present) were kept and reps 0-4 were run, qwen3 was run from scratch into a new file. Every record in `all2.jsonl` is from `e562d9012`. Haiku was unaffected (file deleted before its first run).
- Arm mapping changed in the instrument (see above): `charter: true` for ON, default for OFF. The edit is applied in the pinned worktree; applying it to the main checkout was denied by the permission layer, so the parent must apply the one-line change (`packages/benchmarks/src/subagent-charter-ablation.ts`, `.withDynamicSubAgents`: `...(arm === "on" ? { charter: true } : {})`). The `report` labels ("charter on (default)", "charter off (charter:false)") and its `gitSha: "5afeb4ccc"` are stale text only; not changed.
- n: haiku 30 ON / 40 OFF, cogito 20 / 20, qwen3 10 / 10; only haiku met the requested n. Unseeded, temperature 0.7, two scripted scenarios on one parent shape.
- Frontier spend: 70 measured haiku runs, about 1.9M tokens total (cache reads included, per-run totals above); estimate under USD 3 at haiku-class list rates (price not read from billing). Cap of USD 8 not approached. NVML mismatch on this host unchanged; Cortex server was running but idle; Ollama had no other loaded model at start.

### Ledger (re-gate)

Written 2026-12-08 (later session, from the main checkout, input `all2-report.json`): entry id `9ea62461-82e1-4b4e-84f4-32c2a9cf9d60`, decision `reject`, lift 0.0pp aggregate, +1.8% billed tokens, 3 tiers; the ledger now has 92 entries. The command exits 1 on a reject decision; the ledger append succeeded. Command as run:

```
bun run rax -- eval gate --report <all2-report.json> --baseline charter-off --candidate charter-on --ledger wiki/Research/Harness-Reports/improvement-ledger.json
```
