---
type: research
status: complete
created: 2026-12-02
tags: [harness-report, learning, tool-arguments, recovery-hint, experience-store, skills, healing, cortex, spike]
---

# Learning pipeline audit: why a fixed tool call is not remembered

**Question (owner, 2026-12-02).** Cortex run `01M8T5D34AKW77R2Y8W7VXD6KJ` (gemini-3.1-flash-lite, `reactive` strategy) called `notion/notion-create-pages` three times. The first two calls failed argument validation and the third succeeded:

| Try | `pages[0].properties` shape sent | Server error |
|---|---|---|
| 1 | `{Name: {title: [{text: {content}}]}}` | `pages.0.properties.Name: Invalid input` |
| 2 | `{title: {title: [{text: {content}}]}}` | `pages.0.properties.title: Invalid input` |
| 3 | `{title: "<string>"}` | success |

Which framework mechanisms exist to make a later run better than this one? Which of them are wired, on by default and firing? Why did none of them keep this correction?

**Method.** The audit is read-only and spent zero model tokens. It reads code, `apps/cortex/.cortex/cortex.db` (opened read-only, 34 runs and 37 `AgentStarted` events dated 2026-12-01/02), 4,287 trace files under `~/.reactive-agents/traces/` and 1,574 trace JSONL files under `packages/benchmarks` and `wiki/Research/Harness-Reports`. It also ran `rax-diagnose`. The scan script and the aggregate counts are in [`2026-12-02-learning-pipeline-audit/`](2026-12-02-learning-pipeline-audit/). The aggregate holds no argument values and no user content.

## 1. Answer in brief

1. **No mechanism records a tool-argument correction.** The one store whose record type fits is `ExperienceStore`, which has `errors[].recovery` and `toolCallObservations`. Its only write site hardcodes `errors: []` (`packages/runtime/src/engine/phases/agent-loop/reasoning-post-think.ts:161`). No code anywhere produces `toolCallObservations` (`packages/memory/src/services/experience-store.ts:29` is the only hit). **The lesson is never recorded.**
2. **Every cross-run store was off in every Cortex run.** All 37 `AgentStarted` configs in cortex.db show `memory:false, experienceLearning:false, memoryConsolidation:false, selfImprovement:false`; only `reactiveIntelligence:true` is on. The builder defaults match: `_enableMemory = false` (`packages/runtime/src/builder.ts:434`) and `_enableExperienceLearning = false` (`builder.ts:553`). Even a fixed write site would have stored nothing in Cortex.
3. **The first failure was avoidable inside the run.** The tool's own wire schema already said `properties` values are `string | number | array | null` (`additionalProperties` in the recorded body at iteration 0). The recovery hint flattened that to `properties: object`, for two reasons. `renderSchemaNode` stops at depth 2 and never renders `additionalProperties` (`packages/reasoning/src/kernel/capabilities/attend/tool-formatting.ts:222,237-245`). The 600-char cap then truncated the parameter list mid-word (`tool-formatting.ts:220,269`). The hint also ignored the exact failing path the server named (`pages.0.properties.Name`).
4. **Healing could not have repaired it.** The healing pipeline works only on top-level parameters: tool name, parameter-name alias, unwrap, path and type coercion (`packages/tools/src/healing/healing-pipeline.ts:22-94`). Nothing walks a nested JSON Schema. The learned-alias inputs it does accept are passed as empty objects at both live call sites (`packages/reasoning/src/kernel/capabilities/act/act.ts:210-211`, `act/tool-observe.ts:437-438`).
5. **This is a pattern, not a one-off.** The corpus has 380 cases where a tool failed and the same tool then succeeded with changed arguments in the same run. They span 292 runs, 13.7% of runs with tool calls, and burned about 2.0M tokens on the iterations that produced the failed calls. Of the 131 argument-validation cases, 101 repeat a (tool, error path) pair already seen in an earlier run. The Notion agent alone hit the same `properties` error in **7 of its 9 runs**.

## 2. Mechanism inventory

Columns: **Wired** = a production code path calls it. **Default** = state in a bare builder, then in Cortex. **Fires in Cortex** = evidence from the 34 cortex.db runs. **Read-back changes a later run** = a later run's prompt or tool calls differ because of what was written.

| # | Mechanism | Entry point | Enabled by | Wired | Default (bare / Cortex) | Writes | Read back at | Fires in Cortex | Read-back changes a later run? |
|---|---|---|---|---|---|---|---|---|---|
| M1 | `learn` kernel capability (`LearningPipeline`) | `packages/reasoning/src/kernel/capabilities/learn/learning-pipeline.ts:100`; called from `kernel/loop/iterate-learn-seam.ts:43` | none (no builder option) | Seam only. The sole implementation is `NoopLearningPipelineLayer` (`learning-pipeline.ts:116`); `bun run repo find LearningPipeline` shows no other Layer | Noop / Noop | nothing | nothing | Calls a noop every iteration | **No.** Dead seam. |
| M2 | ExperienceStore (cross-run tool patterns and error recoveries) | `packages/memory/src/services/experience-store.ts:57-262`; layer `packages/runtime/src/runtime.ts:613-615` | `.withExperienceLearning()` (`builder/withers/capability-progress.ts:60`) | Write: `reasoning-post-think.ts:141-165`. Read: `bootstrap/skill-postprocess.ts:176-190` sets `experienceTips`; `phases/agent-loop/reasoning-think.ts:69-80,166` appends "Learned from prior runs" to memory context | off / off (0 of 37) | tool-sequence patterns only; `errors: []` hardcoded (`reasoning-post-think.ts:161`) | memory context of the next run (cap 1 tip on `local`, 3 otherwise) | **No** (flag off) | Partly. Tips reach the prompt, but they can only say which tools succeeded together. The `experience_error_recoveries` table is never written, so the "When X fails with Y: Z" tip (`experience-store.ts:253-256`) can never appear. |
| M3 | Procedural memory: learned "skill fragment" (RI skill synthesis) | write `packages/runtime/src/engine/finalize/local-learning.ts:113-128`; synthesis `packages/reactive-intelligence/src/learning/learning-engine.ts:142-180` | memory on (ProceduralMemory is in the memory layer) + RI | Write wired. Read: `memory-service.ts:163` `listActive` → `skill-postprocess.ts:61-84` | off / off | config recipe (strategy, temperature, maxIterations, tool filtering mode); `skill-synthesis.ts:57-90` | bootstrap: picks a matching fragment, **logs "Applying learned skill"** and sets `ctx.metadata.appliedSkill*` | No (memory off) | **No.** Read-back only logs and records the outcome (`local-learning.ts:154-200`); it changes no config or prompt. The fragment holds no tool or argument knowledge at all. |
| M4 | SkillStore + synthesized `SkillRecord` (Agent Skill format) | `local-learning.ts:130-146` → `skillFragmentToSkillRecord` (`reactive-intelligence/src/learning/skill-synthesis.ts:110-140`); layer `runtime.ts:640-643` | memory on, `skillPersistence !== false` | Wired. Resolver loads from store (`reactive-intelligence/src/skills/skill-resolver.ts:372`) | off / off | a skill whose instructions tell the **model** harness settings ("Temperature: 0.7, Max iterations: 16", `skill-synthesis.ts:119-131`) | skill catalog; full text when auto-activated | No. cortex.db `skills` table holds 0 rows; `MemorySnapshot.skillsActive` lists only the hand-written `cortex-lab-test` (27 of 37) | **No useful change.** Settings the model cannot act on are noise if activated. Never tool knowledge. |
| M5 | Authored skills (`withSkills`, `activate-skill`) | Cortex `apps/cortex/server/services/chat-session-service.ts:1242` (every chat agent gets `withSkills()`) | `withSkills()` | Wired | off / **on** | none (hand-written files) | skill catalog + activation | `activate-skill` called once in 34 runs, and that call failed | Only if a person writes the lesson into a SKILL.md. No automatic path from a run. |
| M6 | Skill evolution / refine | `packages/runtime/src/engine/finalize/skill-outcomes.ts:82-87`, `packages/runtime/src/agent/skill-refine.ts:87` | memory on (usage stats); explicit refine call | Wired | off / off | usage stats, LLM-refined skill text | skill store | No | Not for tool arguments. It refines existing skill text and never derives a lesson from a tool trace. |
| M7 | Debrief store (prior-session summary) | `engine/finalize/debrief-synthesis.ts:353`; read `reasoning-think.ts:180-200` | memory on | Wired | off / off | outcome, summary, `errorsEncountered` (error strings only), `lessonsLearned` (LLM, skipped on local tier) | next run's memory context ("Prior Session"): last debrief for the agent, < 72 h | No. `cortex_runs.debrief` is NULL for 34 of 34 | Weak. The error string can return, but without the fix that worked, and only from the single latest run. |
| M8 | Episodic / semantic memory, Zettelkasten | `packages/memory/src/runtime.ts:47-50`; bootstrap `memory-service.ts:150-180` | `.withMemory()` | Wired | off / off | episodes, semantic facts | bootstrap memory context, `recall` | No. `MemorySnapshot` shows episodic 0 / semantic 0 in 37 of 37; `recall` is hidden ("no recallable key in window") | Not shaped for tool contracts. |
| M9 | RI calibration (per-model entropy thresholds) | `reactive-intelligence/src/runtime.ts:44`; `learning-engine.ts:110-124` | RI (default on) | Wired, persisted to `~/.reactive-agents/calibration.db` (`types.ts:430`) | on / on | entropy score history per model | entropy sensor thresholds | Yes (file modified 2026-12-01) | Yes, but only controller thresholds. No tool knowledge. |
| M10 | RI bandit (strategy per model × task category) | write `learning-engine.ts:126-129`; read `StrategySelectorService` (`reactive-intelligence/src/runtime.ts:127-131`) → `runtime/src/engine/phases/strategy-select.ts:29` | write: RI. Read: `learning.banditStrategySelection.enabled` | Wired | write on, **read off** / same | arm stats (212 rows in calibration.db) | strategy selection, only when opted in | Writes yes | **No by default.** Write-only unless the opt-in is set. |
| M11 | Learned tool/parameter aliases (calibration) | schema `packages/llm-provider/src/calibration.ts:108-120` ("populated after N≥3 observations"); producer `reactive-intelligence/src/calibration-probe.ts:93` | none | **No.** `extractProbeAliases` has no production caller; both healing sites pass `{}` (`act.ts:210-211`, `tool-observe.ts:437-438`) | n/a | nothing | nothing | No | **No.** Dead on both ends. |
| M12 | Tool-call healing (in-run, deterministic) | `packages/tools/src/healing/healing-pipeline.ts:22`; called from `act.ts:197`, `tool-observe.ts:432` | always | Wired | on / on | nothing persisted | n/a | Yes (every call) | In-run only. Top-level parameters only; cannot touch `pages[].properties.<key>`. |
| M13 | Recovery hint on argument-validation errors (in-run) | `packages/reasoning/src/kernel/capabilities/act/recovery-hint.ts:125-127` → `attend/tool-formatting.ts:257-270` | always | Wired at `tool-execution.ts:824` (passes the schema). The second site, `tool-execution.ts:609`, passes no schema and falls back to "Review the expected parameters above" | on / on | n/a | n/a | Yes. Both Notion failures carried it | In-run only. In the target run it rendered `properties: object` and lost the value types (see §4). |
| M14 | Schema promotion after an argument error (tool schema allocator rule 2) | `reasoning/src/kernel/capabilities/reason/tool-schema-allocator.ts:180-189,236`; inputs `resolve-think-surface.ts:240-242` | `disclosure: auto` | Wired | on / on | n/a | n/a | Yes. The target run's tool-schema hash changes at iteration 9; the Notion body grows from 2,380 to 13,147 chars with descriptions | In-run only. Every new run starts compact again: descriptions are stripped on compact profiles (`wire-parameter-schema.ts:159-166`). |
| M15 | RI tool-failure redirect + repeated-identical-failure signal (in-run) | `reactive-intelligence/src/controller/dispatcher.ts:99`; `reasoning/src/kernel/loop/iterate-control-plane-seams.ts:94` | RI on | Wired | on / on | n/a | n/a | `tool-failure-redirect` 4 times; signal effect "remediated" 3 times, "ignored" once, "ambiguous" twice | In-run only. The nudge says "retry with corrected arguments" and carries no shape information. |

**Summary.** The harness has four in-run recovery mechanisms that work (M12 to M15). It has eleven cross-run mechanisms. Of those, one is a dead seam (M1), two are dead on both ends or write-only (M10 read side, M11), and three write things that do not change a later run's behavior (M3, M4, M6). The ones that could change a later run (M2, M7, M8) depend on memory, which Cortex chat agents do not enable. **None of the fifteen carries "this tool's argument at this path takes this shape" from one run to the next.**

## 3. Frequency (zero-token spike)

Query: [`scan-fail-then-succeed.ts`](2026-12-02-learning-pipeline-audit/scan-fail-then-succeed.ts). It reads `tool-call-end` from JSONL traces and `ToolCallCompleted` from cortex.db (deduplicated by runId). A **pair** is one or more consecutive failed calls of tool T followed by the next successful call of T, when the successful call's arguments differ from every failed call's arguments. **Tokens** are the input plus output tokens of every model call in the iterations that emitted the failed calls. That is an upper bound on what the failures cost, because an iteration can also carry other calls. Full counts are in [`aggregate.json`](2026-12-02-learning-pipeline-audit/aggregate.json).

| Measure | Value |
|---|---|
| Runs seen / with tool calls / with any failed call | 5,648 / 2,138 / 633 |
| Tool calls / failed calls | 11,113 / 1,614 |
| Failed calls by class | other 469, harness refusal 382, argument validation 331, not found 282, policy denied 121, timeout 29 |
| **Fail-then-succeed pairs** | **380 in 292 runs (13.7% of runs with tool calls)** |
| Pairs by class | argument validation 131, other 110, harness refusal 58, policy denied 42, not found 38, timeout 1 |
| Failed attempts / iterations / tokens across all pairs | 598 / 495 / 2,007,005 |
| Argument-validation pairs: failed attempts / tokens | 202 / 819,412 (median 1 failure and 2,872 tokens per pair) |
| Argument-validation pairs with an error path in the message | 131 of 131 (for example `pages.*.properties.Name`, `type`, `query`) |
| Argument-validation pairs by model tier | local 123, frontier 8 |
| **Recurrence:** (tool, error path) signatures among argument-validation pairs | 30 signatures, 16 in ≥2 runs, covering 117 of 131 pairs |
| **Upper bound a cross-run lesson could prevent:** pair whose (tool, error path) appeared in an earlier run | **101 pairs, 155 failed attempts, 133 iterations, 636,627 tokens** |
| How the success differed from the failure (argument validation) | value changed only 50, missing field added 50, mixed 23, nested value collapsed to its leaf string 6 (all Notion), retype 1, field dropped 1 |

Top recurring argument-validation signatures:

| Signature (tool, error path) | Runs | Models | Failed attempts | Tokens |
|---|---|---|---|---|
| `umami/get_website_metrics`, `type` (enum) | 23 | 5 | 41 | 286,127 |
| `web-search`, `query` (missing; raw string sent) | 23 | 2 | 37 | 51,616 |
| `code-execute`, `language` (enum) | 12 | n/a | 12 | 18,684 |
| `shell-execute`, `command` | 10 | n/a | 21 | 25,234 |
| `file-write`, `path` | 9 | n/a | 16 | 4,348 |
| `notion/notion-create-pages`, `pages.*.properties.{Name,title}` | 6 (+3 at `pages.*`) | 2 Gemini models | 9 | 75,437 |

**The Notion agent's timeline** (cortex.db, agent `01M8RYZP…`, 9 runs with `notion-create-pages` between 2026-12-01 22:17 and 2026-12-02 01:20 UTC). Seven of 9 runs failed the first call: 10 failed attempts and about 82.6k tokens on the failing iterations. In the target run that was 13,865 of 61,772 tokens (22%) and 2 of 12 iterations, plus one RI redirect nudge. The two runs that succeeded on the first try used other models (gemini-2.5-flash, gemini-4-carbon).

**Caveats.** Bench sessions rerun the same tasks, so the recurrence numbers are inflated relative to organic use; treat 101 as a ceiling. The pair rule cannot tell a model that fixed its arguments from one whose success came for another reason (for example the 31 pairs that succeed in the same iteration as the failure). The transform classes are heuristic. 59 of 131 argument-validation pairs had calls to other tools between the failure and the success.

## 4. Root cause for the Notion case

Ranked by how much each break, if fixed, would have changed the outcome:

1. **Not recorded: no mechanism exists.** No code turns a fail-then-succeed pair into a stored record. ExperienceStore has the fields for it, but its write site passes `errors: []` (`reasoning-post-think.ts:161`) and nothing fills `toolCallObservations`. Break point: **not recorded.**
2. **Off where it ran.** All learning stores need `.withMemory()` or `.withExperienceLearning()`, and Cortex enables neither (37 of 37 runs). Even a recorded lesson would not have been stored in Cortex. Break point: **store absent by default.**
3. **The first failure was a hint defect, not missing knowledge.** At iteration 0 the wire schema shipped compact. Descriptions were stripped, including "outside a database the only allowed property is `title`" (`wire-parameter-schema.ts:159-166`). The value types were kept: `properties.additionalProperties: anyOf [string, number, array, null]`. After try 1 the hint showed `pages (array of object {properties: object; …})` and was truncated at 600 chars. `renderSchemaNode` hits `RECOVERY_SCHEMA_MAX_DEPTH = 2` at `properties` and has no branch for `additionalProperties` (`tool-formatting.ts:222,237-245`). The server's exact path `pages.0.properties.Name` was in the error text, but the hint does not use it. A hint resolved at that path would have read "`pages[].properties.<key>`: string | number | array | null", which is the fix.
4. **Promotion helped, but only half.** After try 1, allocator rule 2 shipped the full schema at iteration 9. The model then changed `Name` to `title`, following the newly visible description, but kept the rich-text object. Try 3 used the string. The value shape was never stated in plain words on any channel.
5. **Healing could not map the shape.** No healing stage works below top-level parameters. The one learned input (`knownParamAliases`) is a top-level key rename and is passed as `{}` in any case. A rule that collapses a nested object to its leaf string would fit this case: 6 of 131 corpus pairs, all Notion.
6. **Instrument gap (my package).** `rax-diagnose cause/attribute` reports this run as `not-failed (decisive)`. It has no lens for "recovered failures cost 22% of the run". A recovered failure that recurs across runs is invisible to the improvement loop, which picks the top harness reason only among failed runs.

## 5. Design options (domain-neutral: keyed by tool name and argument path; no tool- or server-specific logic)

The term **tool-argument lesson** below is proposed, not ratified. Add it to the ontology before code or docs use it. Suggested definition: a record, keyed by tool, tool-schema hash and argument path, of a shape the tool rejected and the shape it then accepted.

### Option A (rank 1): path-addressed recovery hint (in-run, no persistence; the prerequisite)

- **What:** on an argument-validation error, extract the failing path from the error (`pages.0.properties.Name`) and resolve it in the tool's own JSON Schema. Render that subschema in full: type, `enum`, `additionalProperties`, `anyOf`, and its `description` even under a compact profile. Fall back to today's whole-tool render only when no path resolves. Give the schema-less site (`tool-execution.ts:609`) the same schema.
- **Where:** `packages/reasoning/src/kernel/capabilities/act/recovery-hint.ts:125-127` and `attend/tool-formatting.ts:220-270`, owned by the reasoning domain warden. One home for the class: the hint already exists. This extends it and adds no second channel.
- **Trigger frequency:** 331 failed argument-validation calls; 131 recovered pairs, all with an extractable path. It also improves every later lesson (options B and C), because a lesson is only as good as the path it names.
- **Token cost:** charged only on failing calls. A path-scoped render is usually shorter than today's 600-char blob, so expect net 0 to +40 tokens per failure.
- **Zero-token spike:** for each of the 131 pairs, take the tool body from the recorded `llm-exchange.toolSchemas.bodies`. Resolve the error path and validate the failed value and the succeeding value against the subschema at that path. Report the **discriminating rate**: the subschema rejects the failure and accepts the success. Print 10 rendered hints for review. **Build if the discriminating rate is ≥ 50%.**
- **A/B decision rule:** H3 frozen suite plus a bench session with a fixture tool whose schema has nested `additionalProperties` and enum paths. Run k=5 on `qwen3:4b`, `cogito:8b` and one frontier model (gemini-3.1-flash-lite). **KEEP** if mean failed attempts per recovered pair drop ≥ 25% on ≥ 2 tiers, accuracy does not regress more than 3 pp, and token overhead is ≤ 2%. Otherwise KILL.

### Option B (rank 2): tool-argument lesson, recorded at run end and shown next run

- **What:** at run end, for each argument-validation pair, derive a lesson from types only, never values. Example: `notion/notion-create-pages · pages[].properties.<key> · rejected object(array) · accepted string`, plus the option A subschema line. Store it with occurrence count and tool-schema hash; drop it when the hash changes. Read it back when the tool is on a later run's tool surface. Attach one line to that tool's wire description, which also survives compact profiles, and pre-promote the tool to full schema (allocator `promoted` input). Lessons cost nothing when the tool is not offered.
- **Where:** write in the shared finalize path (`packages/runtime/src/engine/finalize/`, next to `local-learning.ts`), per AGENTS.md pitfall 12 (outcome logic in the shared substrate). Store: **reuse `ExperienceStore`** (`experience_error_recoveries` already has `tool, error_pattern, recovery, occurrences`). Fix its write site (`reasoning-post-think.ts:161`) rather than add a sixth store. Read in tool-surface resolution (`reasoning/src/kernel/capabilities/reason/resolve-think-surface.ts:240-242`). Owners: memory domain warden (store), runtime domain warden (finalize write), reasoning domain warden (surface read).
- **Owner decision needed:** today the store exists only with memory on, so it would fire in **0 of 37** Cortex runs. The options are (a) make ExperienceStore default-on with its own small DB, as calibration does at `~/.reactive-agents/calibration.db`, or (b) have Cortex chat agents enable experience learning. Either is a default change and needs the ablation-warden lift bar.
- **Trigger frequency:** ceiling of 101 of 131 argument-validation pairs, 155 failed attempts and about 637k tokens in the corpus. Notion agent: 6 of 7 failing runs came after a run that could have taught the lesson.
- **Token cost:** about 25 to 40 tokens per lesson line per iteration while the tool is on the surface. Cap at 1 lesson per tool and 3 per surface. Pre-promotion costs the tool's full-schema delta (Notion: about +2.7k tokens per iteration). Make pre-promotion a separate arm.
- **Zero-token spike:** replay the corpus in run order and build lessons from earlier pairs. For each later run, check whether its first failed call matches a stored (tool, path) key (hit rate) and whether the lesson's accepted shape validates the later success (correctness rate). Count stale hits after a schema-hash change. **Build if the hit rate is ≥ 30% of later argument-validation failures and correctness is ≥ 80%.**
- **A/B decision rule:** two arms: lessons seeded from a prior session versus no lessons. Same fixtures as option A plus the umami and Notion-shaped enum and nested cases as scripted MCP fixtures, on ≥ 2 tiers, k=5. **KEEP** if the first-attempt success rate on lesson tools rises ≥ 20 pp on ≥ 2 tiers, with ≤ 2% token overhead on runs where the tool is offered but not needed and no accuracy regression above 3 pp.

### Option C (rank 3): learned rewrite rule in healing (pre-execution, deterministic)

- **What:** when a pair's transform is mechanical, store a rewrite keyed by (tool, path, rejected-shape signature) and apply it in a healing stage before execution. Mechanical means: a nested value collapsed to its single leaf string, a key renamed, or a raw string wrapped into the one required parameter. This revives the dead `knownParamAliases` input for the key-rename case.
- **Where:** `packages/tools/src/healing/` (a new stage after `value-shape-healer`), fed at `act.ts:210-211` and `tool-observe.ts:437-438` in place of `{}`. Owners: tools and reasoning domain wardens.
- **Trigger frequency:** low. Collapse 6 of 131 (all Notion), key-rename 1. The 46 "raw string sent as arguments" pairs (mostly `web-search`) are a static healer gap, not a learned one. Check them against `param-structure-healer.ts` first.
- **Token cost:** zero model tokens. The risk is a silent semantic rewrite; any applied rewrite must emit a healing action in the trace.
- **Zero-token spike:** apply candidate rewrites offline to every later failed call with the same key and count how many would then validate against the schema. **Build only if a second tool family shows the same transform in ≥ 3 runs.** Today only one family does, so C stays parked behind A and B.
- **A/B decision rule:** as option B, with the rewrite arm against the lesson arm. KEEP only if it beats option B's first-attempt success on ≥ 2 tiers with no wrong-rewrite incidents in the trace.

### Not recommended

- **Synthesizing Agent Skills from runs** (extending M3/M4). Today's synthesized skill tells the model harness settings it cannot act on. A lesson keyed to one tool and one path is far narrower than a skill. Start with option B and promote a lesson to a skill only after it holds across agents.
- **Implementing M1 (`learn` capability) first.** The seam has a contract but no consumer need. Option B's write fits the shared finalize path better than a per-iteration hook; a fail-then-succeed pair is only known once the success lands.

## 6. Follow-ups outside the options (findings for domain wardens)

| Finding | Anchor | Owner |
|---|---|---|
| ExperienceStore write drops errors; `toolCallObservations` has no producer | `packages/runtime/src/engine/phases/agent-loop/reasoning-post-think.ts:161`; `packages/memory/src/services/experience-store.ts:29` | runtime, memory |
| Recovery hint depth cap and missing `additionalProperties`; truncation | `packages/reasoning/src/kernel/capabilities/attend/tool-formatting.ts:220-245` | reasoning |
| Second hint site passes no schema | `packages/reasoning/src/kernel/capabilities/act/tool-execution.ts:609` | reasoning |
| Learned alias maps dead on both ends | `packages/llm-provider/src/calibration.ts:108-120`; `packages/reactive-intelligence/src/calibration-probe.ts:93`; `act.ts:210-211`; `tool-observe.ts:437-438` | llm-provider, RI, reasoning (wire or delete) |
| `learn` kernel capability is a noop-only seam | `packages/reasoning/src/kernel/capabilities/learn/learning-pipeline.ts:100,116` | reasoning (wire or delete) |
| "Applying learned skill" logs but changes nothing; the synthesized skill text is un-actionable for the model | `packages/runtime/src/engine/bootstrap/skill-postprocess.ts:61-84`; `packages/reactive-intelligence/src/learning/skill-synthesis.ts:119-131` | runtime, RI |
| Bandit is write-only by default | `packages/reactive-intelligence/src/runtime.ts:127-131` | RI |
| `rax-diagnose` has no cost lens for recovered failures | `packages/diagnose` (harness-warden owns this) | harness-warden |

## 7. Reproduce

```bash
bun wiki/Research/Harness-Reports/2026-12-02-learning-pipeline-audit/scan-fail-then-succeed.ts /tmp/out.json \
  ~/.reactive-agents/traces/*.jsonl <repo JSONL traces> --db apps/cortex/.cortex/cortex.db
sqlite3 -readonly apps/cortex/.cortex/cortex.db "select json_extract(payload,'$.config.mechanisms.memory'), json_extract(payload,'$.config.mechanisms.experienceLearning'), count(*) from cortex_events where type='AgentStarted' group by 1,2"
sqlite3 -readonly apps/cortex/.cortex/cortex.db "select e.seq, json_extract(e.payload,'$.toolSchemas.hash') from cortex_events e where e.run_id='01M8T5D34AKW77R2Y8W7VXD6KJ' and e.type='LLMExchangeEmitted'"
bun packages/diagnose/src/cli.ts cause ~/.reactive-agents/traces/01M8T5D34AKW77R2Y8W7VXD6KJ.jsonl
```
