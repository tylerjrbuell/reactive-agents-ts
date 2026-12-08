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
