---
type: harness-report
status: spike
created: 2026-12-02
tags: [calibration, harness, model-class, tier, spike, zero-token]
---

# Calibration by class, not model: zero-token spike

**Question.** Per-model calibration (`packages/llm-provider/src/calibration.ts` `loadCalibration(modelId)`) changes harness behavior only for the 9 models that have a JSON record. An unprobed model gets nothing. Can stored traits resolve model, then family, then tier, with in-run failure signals overriding them? Does a fix fit before 0.20.0?

**Answer, short.**

1. Today **4 calibration fields change default behavior**. Two more change it only when a user opts in, and 4 change nothing (inventory below).
2. **A family fallback is unsafe for every behavioral trait we measure.** Traits differ inside a name family (cogito 8b vs 14b) and inside an architecture family (llama: cogito:8b vs llama3.2:3b; qwen2: cogito:14b vs qwen2.5-coder). The name family and the architecture family do not even agree: cogito:8b is llama, cogito:14b is qwen2. A family layer would copy wrong values to new models. **Recommendation: no family layer for behavior.** Use the model record, then the tier/provider default, with in-run signals on top. Family stays where it already lives: structural facts the capability probe reports (`tokenizerFamily`).
3. **The learning instrument is broken.** The observation recorder writes `dialect: "none"` for 1629/1629 runs. It undercounts parallel iterations (0/50 runs vs 20/51 in traces, same model, same window). So the "learned" tier would downgrade every model to `sequential-only`. Fix this before any design that learns traits.
4. **Release-sized:** the two recorder fixes (runtime-owned, small) and doc/deprecation notes. **Not release-sized:** the resolution redesign. Every behavior change it brings (a parallel-call hint for unprobed models, in-run act-or-answer escalation) is a new default and needs an ablation on at least 2 tiers.

Method: zero tokens. Read the code. Read the 9 shipped records, 1629 local observation runs (47 model ids) and 4100 recorded runs in the local trace store (aggregate only). Read the H3 corpora `h3-v019-*` (249 runs) and `h3-v020-rc` (65 runs). Ollama `/api/tags` supplied the architecture family (a metadata listing, no inference). Scripts: [scripts/variance.ts](2026-12-02-calibration-by-class-spike/scripts/variance.ts), [scripts/signals.ts](2026-12-02-calibration-by-class-spike/scripts/signals.ts).

## 1. Inventory: every field and what reads it

Resolution today: the engine resolves calibration once per run. With `calibration: "auto"` (the default when reasoning is on), it loads the shipped record. Learned and community tiers join only if opted in (`.withCalibration("auto", { learned, community })`). With no record, no community profile and no learned threshold, `resolveModelCalibrationWithProvenance` returns `undefined` (`packages/runtime/src/calibration-resolver.ts:117`). Every consumer then takes its "absent" branch. The `defaultCalibration` at `calibration-resolver.ts:67` applies only to an unprobed model that has crossed the learned threshold. So an unprobed model can flip from "absent" behavior to "default" behavior (e.g. `systemPromptAttention: "moderate"`) once it has 5 observed runs, and only if the user opted in.

| Field | Consumer (file:line) | Effect | Unprobed model gets | Default-on? |
|---|---|---|---|---|
| `parallelCallCapability` | `packages/reasoning/src/kernel/capabilities/reason/parallel-tool-hint.ts:63` | Batching sentence added to the system prompt only when `"reliable"` | **No hint** (local tier and custom prompts; the mid+ base prompt already has the sentence) | Yes (switch ON, calibration-gated since 2026-11-19) |
| `parallelCallCapability` | `packages/reasoning/src/strategies/blueprint.ts:161-163` | Worker concurrency cap 1 / 2 | Tier heuristic | Yes (blueprint strategy only) |
| `observationHandling` | `packages/reasoning/src/kernel/capabilities/reason/think.ts:431` | `"uses-recall"` keeps `recall` on the tool surface (recall gate force-on) | Recall gate decides | Yes |
| `observationHandling` | `packages/reasoning/src/kernel/capabilities/decide/tool-call-refusals.ts:182` | Recall counts as ready (not refused) | Ready only if a recall key is visible in the window (an in-run signal already) | Yes |
| `observationHandling` | `packages/reasoning/src/kernel/policy/harness-plan.ts:194` | `"hallucinate-risk"` raises `scaffoldingLevel` | none | **No reader** (`calibration.ts:9-12` header) |
| `optimalToolResultChars` | `packages/reasoning/src/kernel/loop/runner-profile-overrides.ts:29` (via `buildCalibratedAdapter`, `calibration.ts:293`) | `toolResultMaxChars` 1200 to 2000 | Tier table: local/mid 1200, large 800, frontier 600 | Yes |
| `toolCallDialect` | `packages/llm-provider/src/providers/local.ts:184` (`deriveSupportsToolCalling`) | A confident `"none"` prior (runs ≥ 2) marks the model unable to call tools, so the run uses the text-parse driver | Capability probe (template emits tool tokens) decides | Yes (only qwen2.5-coder records say `none`) |
| `toolCallDialect` | `packages/reasoning/src/strategies/blueprint.ts:162`; `packages/reasoning/src/kernel/loop/runner.ts:236` | Blueprint cap 1; provenance only in the runner | Tier heuristic | Partly |
| `actOrAnswer` | `packages/reasoning/src/harness-config.ts:463-472` (`resolveActOrAnswer`) | Under `"auto"`: proactive / retry / off | Ollama: retry, others: off (already a provider-class default) | **No.** Switch default is off (`harness-flags.ts:210`); every recorded run has `actOrAnswer:false` |
| `classifierReliability` | `packages/runtime/src/engine/phases/agent-loop/setup/classifier.ts:130-137`; `packages/reasoning/src/strategies/adaptive.ts:195`; `packages/reasoning/src/kernel/capabilities/reflect/strategy-evaluator.ts:179` | Skip the classifier LLM call | Classifier runs | No shipped record sets it; learned/community only |
| `systemPromptAttention` | `packages/tools/src/skills/final-answer.ts:188` (via `runtime/.../setup/tool-schemas.ts:234`); `harness-plan.ts:190` | Prune the final-answer description for weak/moderate | Full description | Effectively no: all 9 records say `"strong"` (no-op); harness-plan reader absent |
| `steeringCompliance` | none | none | none | No consumer |
| `knownToolAliases` / `knownParamAliases` | No producer reaches healing. Every `runHealingPipeline` call passes `{}, {}`: `kernel/capabilities/act/act.ts:209-210`, `act/tool-observe.ts:437-438`, `strategies/blueprint/plan-verify.ts:68-69` | none | none | Dead schema fields |
| `digest` | `calibration.ts:221-237` | Stale record dropped, recalibrate signal | n/a | Keep (staleness gate) |

The calibration adapter overlay is empty (`calibration.ts:288-298`). Per-model calibration changes no prompt hook. The tier adapters in `adapter.ts` (`localModelAdapter`, `midModelAdapter`) already key on class.

**What an unprobed model misses today, by default:** (a) the parallel-call hint on the local tier, (b) `recall` force-on, (c) the 2000-char tool-result budget. Nothing else.

## 2. Variance: does a trait hold within a family or tier?

### Shipped records (all `probeVersion: 2`, 2026-10-15)

| model | arch family | tier | steering | parallel | observation | attention | chars | dialect | actOrAnswer |
|---|---|---|---|---|---|---|---|---|---|
| cogito:8b | llama | local | hybrid | sequential-only | uses-recall | strong | 2000 | native-fc | proactive |
| cogito:14b | qwen2 | local | hybrid | reliable | uses-recall | strong | 2000 | native-fc | - |
| llama3.2:3b | llama | local | hybrid | sequential-only | needs-inline-facts | strong | 2000 | native-fc | - |
| llama3.2:latest | llama | local | hybrid | sequential-only | needs-inline-facts | strong | 2000 | native-fc | - |
| qwen2.5-coder:7b | qwen2 | local | hybrid | sequential-only | needs-inline-facts | strong | 2000 | none | - |
| qwen2.5-coder:14b | qwen2 | local | hybrid | sequential-only | needs-inline-facts | strong | 2000 | none | - |
| qwen3:4b | qwen3 | local | hybrid | reliable | uses-recall | strong | 2000 | native-fc | retry |
| qwen3:14b | qwen3 | local | hybrid | reliable | uses-recall | strong | 2000 | native-fc | - |
| gemma4:e4b | gemma4 | local | hybrid | reliable | uses-recall | strong | 2000 | native-fc | - |

- **Zero variance, and the zero comes from the instrument:** `steeringCompliance`, `systemPromptAttention` and `optimalToolResultChars`. `calibration-scoring.ts:7-12` already records why: the old scorer returned "hybrid" both when every channel passed and when none did, "moderate" was unreachable, and the probe stopped at 2000. The scorers were fixed (2026-11-10), but no record was re-probed. **These three values say nothing about models.** Still, `chars: 2000` is live: probed local models get 2000 while unprobed ones get 1200, because of a probe ceiling.
- **Differs within a name family:** cogito 8b vs 14b on `parallel` and `actOrAnswer`. qwen3 4b vs 14b on `actOrAnswer`.
- **Differs within an architecture family:** llama (cogito:8b vs llama3.2) on `observation` and `actOrAnswer`. qwen2 (cogito:14b vs qwen2.5-coder) on `parallel`, `observation` and `dialect`.
- **Identical within a family:** only same-weights aliases (llama3.2:3b = llama3.2:latest) and the qwen2.5-coder 7b/14b pair.
- **Within the local tier:** every behavioral trait takes at least 2 values.

### Learned stall rate (local observations, unforced tool-work iterations)

| family | model | stall rate | learned actOrAnswer |
|---|---|---|---|
| qwen3 | qwen3:4b / qwen3:latest (8b) / qwen3:14b | 0.020 / 0.000 / 0.157 | off / off / retry |
| cogito | cogito:8b / cogito:14b | 0.173 / 0.133 | retry / retry |
| gemma4 | gemma4:12b | 0.022 | off |
| qwen2 arch | qwen2.5:14b / deepseek-r1:14b | 0.000 / 0.829 | off / retry |
| others (local) | llama3.1, gpt-oss, granite4:tiny-h, qwen3.5, mimo-v2.6 | 0 to 0.071 | off / off / retry / off / off |

The stall rate varies 8× inside qwen3 and from 0 to 0.83 inside qwen2. The tier does not predict it either. **Verdict: neither family nor tier is a safe fallback for `parallelCallCapability`, `observationHandling` or `actOrAnswer`.** A wrong fallback in the boost direction (proactive forcing, recall force-on) hurts a model. The canonical evidence is qwen3:4b, where proactive forcing scored 0.00 vs off 0.07 (`calibration.ts:93-95`).

## 3. In-run signals: what the harness can already see live

| Trait | Live signal already in traces | Counts |
|---|---|---|
| parallel calls | `guard-fired tool_call_extracted` `metadata.callCount ≥ 2`, every iteration | H3 v0.19 (hint off): qwen3:4b batched in 24/129 runs, cogito:8b in 13/120 (calibrated `sequential-only`). H3 v0.20-rc (hint on, calibration-gated): qwen3:4b hint in 27/36 runs, batched in 13/36 (18 batched iterations, all after the hint); cogito:8b hint 0/29, batched 2/29. Local store: **unprobed local models batch heavily and never get the hint**: mimo-v2.6 209/470 runs (740 iterations, hint 0 despite the switch on in 108 runs), bonsai-2:27b 40/96, qwen3.5 20/60 |
| tool-call dialect | `tool_call_extracted` `metadata.dialect` per iteration | cogito:8b (calibrated `native-fc`): 70/302 extracted iterations in text dialects in v0.19 (pseudo-code 58, fenced-json 9, nameless-shape 3), 15/80 in v0.20-rc. qwen3:4b: 0 |
| act-or-answer stall | `act-or-answer-tally.ts` counts `noCallStalls` / `unforcedToolWorkTurns` in **every** mode, including off | 1364/1629 observation runs carry the counts. **0 forced requests** in every corpus (switch off everywhere) |
| recall handling | `tool-call-end` for `recall`; `recallKeyVisibleInWindow` already gates readiness | Rare: qwen3:4b 4 recall calls in 129 v0.19 runs, cogito:8b 1. mimo-v2.6 131 (7 failed) |
| classifier reliability | classifier-required tools vs called, at run end | Learned FP rate is 0 to 0.1 for 46/47 ids (deepseek-r1 0.5) |
| calibration in effect | `guard-fired calibration-effect`, `profile-overrides-applied` | Only `observationHandling -> recall-overflow-gate` fires (v0.20-rc: 27 + 22 runs) |

### Instrument defects found (these block any "learn it" design)

1. **Observed dialect is always `"none"`.** Across 1629 observation runs, 0 carry another value, including runs after the 2026-11-18 "native-fc dialect reporting" commit. Path: `runtime/src/engine/execute-success-invariants.ts:86` reads `rr.metadata.lastDialectObserved`. That value is written only when the resolver dispatches (`reasoning/.../dispatch-think-response.ts:288-295`) and is relayed at `strategies/substrate/strategy-run.ts:466`. It ends up recorded at `runtime/src/engine/finalize/telemetry-emit.ts:287`. Traces show the right dialect per iteration (`tool_call_extracted`), so the loss is somewhere between kernel metadata and the recorder. Not root-caused here.
2. **`parallelTurnCount` undercounts.** Same model, same time window: mimo-v2.6 observations show 0/50 runs with a parallel iteration, traces show 20/51. bonsai-2:27b: 3/50 vs 29/51. The count groups `toolCallLog` by `t.iteration` (`telemetry-emit.ts:283`, `observers/run-observer.ts:38`). The same function feeds the community `RunReport.parallelTurnCount` (`telemetry-emit.ts:258`), so community telemetry is wrong too. With `learned: true`, `categorizeParallelRate` (`reactive-intelligence/.../observations-merge.ts:116`) would rate nearly every model `sequential-only`, cloud models included (claude-sonnet-4-6, gpt-4.1 show 0.0 to 0.11).

## 4. Design proposal

### Principle

A stored trait only **unlocks a boost or applies a protective cap** that the class default lacks. The class default must equal today's "absent" behavior, so missing data never changes a run. In-run signals may **demote** a boost inside the run. They never escalate past what the class default plus an ablation allows.

### Resolution order, per trait

```
in-run signal (this run)  >  explicit config  >  model record (shipped | learned | community, digest-checked)  >  tier x provider default
```

- **No family step for behavior traits.** Section 2 shows it is wrong for every measured trait. If a structural trait ever needs a family, it comes from the capability probe (`/api/show` `details.family`, today reduced to `tokenizerFamily` in `providers/local-probe.ts:133`), never a second name table. `profile-resolver.ts` `CAPABLE_LOCAL_PATTERNS` is a tier fallback for registry misses. It is not a family table, so leave it out of this.
- **One resolver.** Extend `runtime/src/calibration-resolver.ts`: `defaultCalibration(modelId)` becomes `classDefault(tier, provider)`. It always returns a calibration with per-field provenance `default`, never `undefined`. Consumers then read one value and drop their `?.` "absent" branches. To keep the change neutral, the class default must encode today's absent behavior (`systemPromptAttention` "strong", `observationHandling` unset/gate, `parallelCallCapability` unset → no hint, `optimalToolResultChars` = tier table). It must not reuse the current `defaultCalibration` values ("moderate", 1200, "partial"). Those would silently prune the final-answer description and cap blueprint at 2 for every unprobed model.

### Per trait

| Trait | Verdict | Class default | In-run override | Owner |
|---|---|---|---|---|
| `parallelCallCapability` | **Keep as record.** Change the hint gate from "record says reliable" to "record does not say sequential-only" (native FC, local tier) | hint ON for native-FC | Demote for the rest of the run after a batched iteration whose calls fail or duplicate (`tool_call_extracted` + `tool-call-end`) | kernel-warden. Needs an ablation: the 2026-11-18 speedups ablation measured only `reliable` models (gemma4:e4b, cogito:14b) |
| `actOrAnswer` | **Keep `retry` as the class default under `auto`** (it already fires only on an observed stall). Proactive stays record-only | Ollama retry, others off (unchanged) | Escalate retry to proactive in-run after N stalls in the run; de-escalate when forced replies fail (`forcedCallSucceeded`) | kernel-warden. New mechanism: spike, then ablation |
| `observationHandling` | Keep `uses-recall` as a record-only boost. `recallKeyVisibleInWindow` is already the in-run override | gate (unchanged) | existing | kernel-warden (no change) |
| `toolCallDialect` | Keep the explicit-claim prior (GH #243 rules). Capability probe stays the arbiter | probe | `tool_call_extracted.dialect` already drives text-parse dispatch per iteration (N2, 2026-11-30) | provider-warden (no change) |
| `optimalToolResultChars` | **Re-probe or drop.** 2000 is the old probe ceiling, not a measurement | tier table | none | provider-warden (re-probe with probe v3 = live tokens) |
| `systemPromptAttention` | Re-probe or drop. All records are the old scorer's "strong" | strong (= full description) | none | provider-warden + tools-warden (`final-answer.ts`) |
| `classifierReliability` | Keep (learned/community only) | classifier runs | end-of-run FP already feeds learning | runtime-warden |
| `steeringCompliance` | **Delete** (no consumer) | n/a | n/a | provider-warden |
| `knownToolAliases`, `knownParamAliases` | **Delete** (no producer reaches healing). Or wire them, but healing is server-agnostic and per-model alias maps are model-name logic by another name | n/a | n/a | provider-warden + tools-warden |
| `harness-plan` scaffold bumps (`harness-plan.ts:190-197`) | **Delete** (no reader) | n/a | n/a | kernel-warden |

### Migration and tests

- Old JSON files keep decoding: Effect `Schema.Struct` ignores excess keys on decode. Removing fields from the exported `ModelCalibration` type breaks callers that construct objects with them. Ship a deprecation JSDoc in 0.20 and delete in the next minor, with a changeset.
- Pin tests: (1) an unprobed model resolves to the class default with provenance `default`, and every consumer behaves byte-identically to today (golden trace diff with `diffTraces`). (2) A record can only add a boost or a cap: a property test over all field values shows no record yields a stricter non-cap path than the default. (3) The recorder writes the observed dialect, and its `parallelTurnCount` matches `tool_call_extracted` on a scripted run.
- Evidence gate before any default change: ablation on at least 2 tiers, including one `sequential-only` model (cogito:8b) and one unprobed batcher (mimo-v2.6 or bonsai-2:27b).

### Size estimate

| Item | Package(s) | LOC (src + test) | Owner | Release-sized? |
|---|---|---|---|---|
| A. Recorder: observed dialect reaches `RunObservation` | runtime (maybe reasoning relay) | ~20 + 40 | runtime-warden | **Yes**: data-quality bug, no behavior change; protects community telemetry |
| B. Recorder: `parallelTurnCount` groups by model reply, not `t.iteration` | runtime | ~15 + 40 | runtime-warden | **Yes**, same reason |
| C. Deprecation JSDoc on `steeringCompliance`, alias maps; correct `calibration.ts` header | llm-provider | ~15 | provider-warden | **Yes** (docs only) |
| D. Class-default resolver, never-undefined, neutral defaults | runtime, reasoning consumers | ~80 + 150 | runtime-warden, kernel-warden | No: touches every consumer; needs the golden-trace pin |
| E. Hint gate "not sequential-only" + in-run demotion | reasoning | ~40 + 80 + ablation | kernel-warden, ablation-warden | No: default-on behavior change |
| F. act-or-answer in-run escalation | reasoning | ~60 + 120 + spike + ablation | kernel-warden, ablation-warden | No: new mechanism (spike first: count stall frequency, already countable from the tally) |
| G. Re-probe shipped records with probe v3 | llm-provider data | 0 src, live tokens | provider-warden | No |
| H. Delete dead fields and readers | llm-provider, tools, reasoning | about -150 | provider-, tools-, kernel-warden | Next minor (type break) |

**Recommendation for 0.20.0:** ship A, B and C only. A and B are why the learned tier cannot be trusted. Fixing them costs little and changes no run. Everything else is post-release, in the order D, then E (ablation), then F (spike, then ablation), then G, then H.

## 5. Caveats

- Observation and trace corpora come from mixed configs, tasks and dates. Parallel and stall rates depend on the task mix (cloud frontier models show "sequential-only" in observations because of defect 2 and the task mix, not ability). Use them for direction only.
- H3 v0.19 ran with `parallelToolHint: false`; v0.20-rc with it on. The qwen3:4b batching difference (24/129 vs 13/36 runs) spans a code change as well as the hint, so it is not a hint lift measurement.
- Defect 1's exact loss point was not root-caused (out of scope for a zero-edit spike). The anchor marks where the value is read as `"none"`.
- Architecture family comes from the local Ollama listing. Cloud models have none.
