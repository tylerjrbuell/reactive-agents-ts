---
type: research
status: complete
created: 2026-12-01
updated: 2026-12-01
tags: [harness-report, context, tokens, tool-schemas, compaction, caching, system-map]
---

# Context economy: a whole-system map of what the model is sent each turn

**Question (owner, 2026-12-01).** The context-starvation A/B came back OPT-IN. qwen3:4b gained +13.3pp (not significant) at +26% tokens. gpt-4o-mini lost 6.7pp (not significant) at +31.5% billed tokens, over the 15% ceiling. Recent fixes each moved one lever. Before patching again: what does each turn's request contain, which mechanism puts each part there, which parts does the model use, and which mechanisms work against each other?

**Method.** Zero tokens. Two data sets:
- **A/B:** the 60 counted runs of `2026-12-01-context-starvation-ablation` (198 LLM exchanges, real provider `tokensIn` on each).
- **Corpus:** `~/.reactive-agents/traces`, last 14 days. 527 runs and 1,935 `think` exchanges with token counts.

Scripts and outputs are in `2026-12-01-context-economy-system-map/`.

## Verdict

1. **Tool schemas are the per-turn budget. Everything else is small change.**
   - On gpt-4o-mini, schemas are **95-96%** of every turn's input in both arms: about 22.5K of 23.9K tokens on the on arm.
   - On qwen3:4b they are **78-81%**.
   - Over 14 days of real runs they are **74.5%** of all `think` input tokens (upper bound, see estimator).
   - For comparison: tool results 13.6%; system prompt (env, persona, goal, skills, index) 7.0%; harness messages (outstanding frame, guidance, other) 1.0%; duplicate replays, guard refusals and compaction stubs together **0.4%**.
2. **The re-send multiplier makes every extra turn cost one full schema set.** The turn-1 fixed mass (schemas, system prompt, task) is sent again on every later turn. That re-send is **60.2%** of all `think` input in the corpus. Failed runs average 6.2 turns and 47.9K input tokens; successful runs average 3.8 turns and 19.2K.
3. **Most shipped schema is for tools the run never calls.** In the A/B, the unused share was 77-92% by tier and arm (S0 census: 77.6% pooled). On gpt-4o-mini, about **72% of the schema chars are description prose**: the full profile keeps descriptions at every depth of the nested MCP schema. The compact rebuild of the same 43 tools is 45.7K chars against 164.1K full.
4. **The A/B's extra cost comes from two mechanisms, not from the three fixes it was registered for.**
   - **qwen3:4b, +5.0K tokens/run:**
     - About 71% is f79093628 (full nested MCP schemas). `notion-create-pages` grew from 363 to 2,347 compact wire chars.
     - About 29% is the tool-index text. 87ab67ab3 and 0d3319340 hid tools under the budget, and the index then lists them: about 527 tokens per turn.
   - **gpt-4o-mini, +20.6K/run:**
     - 45% comes from bigger turns: +2.3K schema tokens per turn from f79093628, even with 4 fewer tools.
     - 55% comes from more turns (3.07 to 3.60), and k=5 cannot attribute that to any commit.
5. **No mechanism owns the per-turn total.** At least 6 window-relative constants size parts of one request independently, in two different units:
   - schema share 25%;
   - latest result up to 35%;
   - older result caps by tier;
   - compaction at 100% of the window;
   - index remainder;
   - the 2,000-token output reserve.

   The schema budget scales with the window. So a 128K model is *allowed* 31.5K tokens of schemas per turn, and gpt-4o-mini used 22.5K.
6. **A real interaction defect: compaction bills schemas in kernel-JSON units.** 0d3319340 fixed that unit error in the schema budget but not in compaction. With all 40 fixture Notion tools visible at a 32K window, compaction's message limit falls to its **2,000-char floor**. See interaction I5.

> **Correction (2026-12-01, same day, instrument).** G1 below was wrong. `llm-exchange.response.cacheReadTokensIn` exists and every gpt-4o-mini exchange in this A/B carries it. Only the bench report hard-coded 0. Re-read from the traces (`packages/benchmarks/src/context-starvation-ablation.ts report`, fixed in §8):
> - **gpt-4o-mini cached share of input: 90.2% (off), 86.0% (on).** Turn 0: 79.7-79.8%. This is cross-run reuse, because runs ran back to back on one prefix. Later turns: 95.0% (off), 88.3% (on).
> - **Billed tokens per run** (`(in - cached) + out`): off 7,347, on 13,301 (**+81%**). Raw: off 66,432, on 87,361 (+31.5%). The ledger's +28.8% "billed" overhead was raw. Re-run the gate on the regenerated report before citing either figure.
> - qwen3:4b (Ollama) reports no cache count. Its runs are now *unmeasured*, not 0.
> - **Consequences.** I7 ("churn likely defeats caching") is mostly falsified on gpt-4o-mini: later turns already hit 88-95%. D2(b)'s -34% estimate is void. Its headroom is the 6.7pp later-turn gap between arms. D1 mostly removes *cached* tokens on cached tiers. Judge it on priced input (`uncached + rate x cached`), not on the billed-token leg, which under-counts its savings.

**Recommendation:** design **D1**, a need-sized schema allocator with compact-then-expand rendering. Before that, the instrument fix in D2(a): cached-token accounting (done in the bench, see the correction above). Predicted effect on the recorded gpt-4o-mini runs: **-63% to -75% of `think` input tokens**. On qwen3:4b: **-3% to +0%** at a 4K budget. Pass-rate risk is real but bounded, and the ablation design is below. D3 is a later correctness item. Do not build D4.

## 1. Ledger (done first)

The gate ran with the approved command and `--activations 30`. It appended one entry to `improvement-ledger.json` (now 78 entries):

| Field | Value |
|---|---|
| id | `5eac3443-4b89-4468-9a35-b3d56732c5a0` |
| decision / status | `opt-in` / `opt-in` |
| liftPp | +3.33 (aggregate over 2 tiers) |
| tokenOverheadPct | +28.8 (billed) |
| regressionBaseline | accuracy, csf-off to csf-on, tiersCovered 2, pinned 2026-12-01T15:36:28Z |
| per tier | qwen3:4b 46.7 to 60.0 (+13.3pp, +26.0% tok, McNemar +3/-1 p=0.625); gpt-4o-mini 66.7 to 60.0 (-6.7pp, +31.5% tok, +0/-1 p=1.0) |

The writer dropped the file's trailing newline (`\ No newline at end of file` in the diff). Nothing else changed.

## 2. Inventory: every mechanism that decides per-turn content

`R` = `packages/reasoning/src`. A "turn" is one `think` request. Defaults are for the code at `bad59e4e2`.

| # | Mechanism | Knob (default) | Owner file | Trigger |
|---|---|---|---|---|
| S1 | Environment block | none (always) | `R/assembly/stages/system-prompt.ts` (`buildEnvironmentContext`) | every turn |
| S2 | Persona / CoT | `persona.system` (tier default) | `R/kernel/capabilities/attend/context-utils.ts` (`buildSystemPrompt`) | every turn |
| S3 | In-prompt tool reference | dialect (only text-parse / weak FC) | `system-prompt.ts` (`buildToolReference`) | non-native-FC |
| S4 | Skills catalog / activated | skills config | `system-prompt.ts` | when skills exist |
| S5 | Goal line | none | `system-prompt.ts` | every turn |
| S6 | RULES block | `verboseRules` (off while lazy disclosure is on) | `R/context/context-engine.ts` | opt-in |
| S7 | Text-parse driver instructions | driver mode | `R/kernel/capabilities/reason/think.ts:474-494` | text-parse |
| S8 | Rationale block | `auditRationale` (off) | `think.ts:512-528` | opt-in |
| S9 | Tool index text | `toolDisclosureMode`: local `index`, mid `hybrid`, large and frontier `discover` (`R/context/context-profile.ts:164,174,184,195`) | `R/kernel/capabilities/reason/tool-index-disclosure.ts` | index or hybrid, with hidden tools |
| S10 | Checklist line, parallel-tool hint | `checklistGuidance` (off), parallel hint (capability-driven) | `think.ts:551-554`, `parallel-tool-hint.ts` | opt-in / capability |
| M1 | Volatile tail (standing frame: outstanding requirements, remaining steps) | contract / assessment | `R/assembly/stages/volatile-tail.ts`, `standing-frame.ts` | when the frame has sections |
| M2 | Guidance (`pendingGuidance`, posture, answer-turn and withheld text) | `prompt.guidance` hook | `think.ts:596-652` (`renderGuidance`) | when a signal is pending |
| T1 | Lazy disclosure / classification prune / keyword relevance | `lazyDisclosure`, `pruneMinTools` | `R/kernel/capabilities/reason/tool-surface.ts:515-553` | every turn |
| T2 | Schema budget | `TOOL_SCHEMA_SHARE` 0.25 x (window - 2000) tok, floor 2,000 (`R/assembly/capability.ts:111,123,133`) | `tool-surface.ts:563-567`, `fitSchemaBudget` `:753` | **index mode only** (`toolIndex`) |
| T3 | Index promotion (hidden tools get schemas within the remainder) | `indexBudget` | `tool-index-disclosure.ts`, `think.ts:675-690` | index mode |
| T4 | Own tools first, never-zero floor, META offer preconditions | none | `tool-surface.ts:577-599,728` | every turn |
| T5 | Stable tool list | `stableToolList` (off; ledger OPT-IN 2026-11-10) | `tool-surface.ts:602-619` | opt-in |
| T6 | Required-tools gate narrowing, pressure-critical gate | gate state | `tool-surface.ts:497-500,627-633` | gate blocking / pressure |
| T7 | Recall overflow gate | `RA_RECALL_GATE` (on) | `think.ts:439-441` | recall offered only with a ref in the window |
| T8 | Control-plane filter (no meta tools on native FC) | none | `think.ts:663-668` | native FC |
| T9 | Wire profile: description strip | `toolSchemaDetail`: local `names-and-types` (strip at every depth), others `full` | `R/kernel/capabilities/reason/wire-parameter-schema.ts:43-55,119` | every turn |
| T10 | MCP parameter schema fidelity | f79093628 full schema, 535b4984e `$ref` inline | `packages/tools/src/mcp/input-schema-parameters.ts`, `packages/tools/src/tool-service.ts:539` | MCP tools |
| T11 | Head-truncation guard (sheds tail tools when the request exceeds `num_ctx`) | none | `R/kernel/capabilities/reason/head-truncation-guard.ts` | over window |
| T12 | Tools withheld (struck turn, answer turn, lean final turn) | `leanFinalTurn` (off) | `think.ts:209-216,707` | 2 unresolved calls / exit gate |
| H1 | Latest result kept whole up to `recencyBudgetChars` | window x 0.35 x 4 chars (`capability.ts:89`) | `R/assembly/stages/project-results.ts:135` | every result |
| H2 | Older results: preview + ref | `toolResultPreserveBudget` local 1200, mid 1200, large 800, frontier 600 | `project-results.ts`, `capability.ts` tier table | result over cap |
| H3 | Execution-time result compression | `resultCompression.budget` | `R/kernel/capabilities/attend/tool-formatting.ts` (`compressToolResult`) | result over cap |
| H4 | Compaction (stubs + digest lines, 87ab67ab3) | limit = (window - output) x 4 - nonMessageChars | `R/assembly/stages/compact-history.ts:36-42`, `R/assembly/compaction.ts` | thread over limit |
| H5 | Duplicate replay (re-pastes the stored full result) and repeat refusal | none | `R/kernel/capabilities/act/guard.ts:448-550,720` | identical re-call / repeated tool |
| H6 | Context-overflow retry (re-project with compaction) | recovery budget | `R/kernel/capabilities/reason/context-overflow-retry.ts` | provider overflow error |
| X1 | Extra turns: exit gate answer turn, open-work predicate (e0504d129), evidence predicate (137eadb8e), verifier, guard vetoes | various | `R/kernel/loop/exit-gate.ts`, `strategy-terminal-decision.ts` | terminal decisions |
| X2 | Synthesis call (`purpose: synthesize`, no tools) | strategy | strategy finalize | end of some runs |

## 3. Per-turn composition, measured

### Estimator

`tokensIn` is the provider's real count: Ollama `prompt_eval_count`, OpenAI `prompt_tokens`. The trace does not record which part of a request is which. So text parts are sized from the trace's `systemPrompt` and `messages` at a chars-per-token rate:
- **qwen3:4b: 3.44.** This is a zero-intercept fit over the 98 qwen exchanges, R² 0.98. C9 measured 3.32 on prose.
- **gpt-4o-mini: 4.0.** This is an estimate (o200k on English). Text is under 10% of gpt input, so a 20% error moves the schema share by under 2pp.

**Schemas = `tokensIn` minus text tokens** (a residual). The split into called and never-called tools is proportional to each tool's rebuilt wire chars for that arm (`wire.ts`, built with each arm's own code).

Known bias: the trace records an assistant tool call as `[tool_use:name]`, without its arguments. So after turn 0 the residual also holds the model's own call arguments. Turn-0 figures are clean; later turns overstate schemas a little. In the A/B, schema residual drifts +0.2 to +1.2K over 5 turns.

### A/B, mean input tokens per `think` turn

| Category | qwen off | qwen on | gpt-4o-mini off | gpt-4o-mini on | Mechanisms |
|---|---|---|---|---|---|
| Schema, tools called in run | 250 | 1,122 | 2,152 | 2,918 | T1-T4, T9, T10 |
| Schema, tools never called | 2,953 | 3,663 | 18,371 | 19,897 | T1-T4, T9, T10 |
| System: env + persona | 90 | 90 | 77 | 78 | S1, S2 |
| System: goal | 75 | 75 | 68 | 70 | S5 |
| System: tool index | 0 | 527 | 0 | 156 | S9, T2 |
| Task message | 81 | 83 | 74 | 74 | |
| Assistant turns (args not logged) | 16 | 18 | 18 | 21 | |
| Tool results (first call) | 445 | 495 | 543 | 661 | H1-H3 |
| Tool results (repeat call / replay) | 0 | 0 | 0 | 0 | H5 |
| Outstanding frame | 17 | 17 | 15 | 16 | M1 |
| Guidance | 37 | 46 | 17 | 24 | M2 |
| **Total (measured)** | **3,968** | **6,136** | **21,358** | **23,915** | |
| Schema share | 80.8% | 78.0% | 96.2% | 95.4% | |
| Unused share of schema | 92.2% | 76.6% | 89.5% | 87.2% | |
| Think turns per run | 3.07 | 2.80 | 3.07 | 3.60 | X1 |

Shape across turns: schemas are flat per turn, and tool results add 0.3-1.9K per turn. Compaction ran in 0 runs and digest stubs appeared in 0 runs. Full table: `ab-composition.txt`.

**Model use of what it was sent.**
- **Schemas:** 77-92% of shipped schema tokens belong to tools the run never called.
- **Results:** only 1.7-3.6% of tool-result chars carried facts that no later call or the final output reused. This bench's results are compact and needed.
- **Replays:** 0 tokens. Repeated identical calls were 0 in every qwen cell and 0.13 per run on gpt on.

### A/B delta attribution (on minus off, per run)

| Tier | Total | Bigger turns | More turns | By mechanism |
|---|---|---|---|---|
| qwen3:4b | +5,005 (+40.6%) | +6,070 | -1,071 (2.80 vs 3.07 turns) | Called-tool schemas **+2,374 (47%)**: f79093628 nested shapes for `create-pages` and `update-page`. Unused schemas **+1,191 (24%)**: f79093628 on the visible tail, partly offset by the budget hiding 13 tools (0d3319340). Tool index text **+1,476 (29%)**: lists the budget-hidden tools (87ab67ab3, 0d3319340). |
| gpt-4o-mini | +20,595 (+31.4%) | +9,205 (45%): +2.3K schema/turn (f79093628; 4 tools hidden by the budget, so 40 vs 44); index +156/turn; results +118/turn | +11,390 (55%): 3.07 to 3.60 turns. `csf-report` 3.2 to 4.2 includes `on#2`'s 3 tool-gate blocks and `dispatcher_early_stop` (finding F3 of the A/B report). The rest is within k=5 noise. | Not attributable to a commit at n=5. |

The registered fixes (open-work predicate, evidence predicate, compaction digests) contribute ~0 tokens directly. Compaction never fired. The predicates change turn counts, which k=5 cannot resolve.

### Corpus (14 days, 527 runs), share of `think` input tokens

| Category | local/ollama | mid/gemini | large/openai | large/gemini | pooled |
|---|---|---|---|---|---|
| Schemas (residual, upper bound) | 63.0% | 84.6% | 68.0% | 78.8% | **74.5%** |
| Tool results | 20.7% | 7.5% | 14.1% | 12.3% | 13.6% |
| of which preview + ref | 8.0% | 1.3% | 4.9% | 1.3% | 4.4% |
| System (env, persona, goal, skills, index) | 9.1% | 5.0% | 10.8% | 6.0% | 7.0% |
| Task | 3.5% | 1.4% | 4.8% | 1.7% | 2.4% |
| Harness messages (outstanding, guidance, other) | 1.4% | 0.7% | 1.8% | 0.6% | 1.0% |
| Duplicate replays + guard refusals | 0.3% | 0.2% | 0.0% | 0.0% | 0.2% |
| Compaction stubs | 0.3% | 0.2% | 0.0% | 0.0% | 0.2% |
| Mean input / turn; turns (runs) | 4,995; 967 (241) | 7,953; 660 (97) | 4,048; 56 (10) | 5,385; 63 (6) | 5,875; 1,935 (527) |

By turn index (pooled): turn 0 is 79% schema at 3.0K per turn. Turns 6-10 are 73% schema and 18% results at 8.9K per turn. Replays, refusals and stubs grow with run length but stay under 1.1% even on turn 11+.

Facts in tool results: **34.8%** of result chars that carry extractable facts are never referenced again by a later call, response or the final output. That is a crude proxy: it misses paraphrase and non-numeric use. Full output: `corpus-composition.txt`.

Replays shipped 12.8K tokens over 15 runs, and refusals 10.7K. That matches the duplicate-replay spike: rule b fired 0 of 381 ok runs and 2 not-ok. **Replays are a correctness question, not a cost one.**

## 4. Interaction map

| # | Mechanism A | Mechanism B | Shared budget / effect | Evidence | Net |
|---|---|---|---|---|---|
| I1 | T2 schema budget = 25% of (window - 2000) | Window size by tier | The budget scales with the **window, not need**. 32K gives 7.7K tok, and 128K gives 31.5K tok. | gpt-4o-mini (mid, 128K) shipped 22.5K schema tok/turn with the budget active. It hid only 4 of 44 tools. | On big windows the budget does not bind, and cost tracks catalog size. |
| I2 | T10 full MCP schemas (f79093628) | T2 budget | More bytes per tool, so the budget fills sooner. | qwen: 43 tools / 3.0K tok to 30 tools / 4.6K tok at turn 0. "Fewer tools in more tokens." | Fidelity and the budget fight; the budget loses on cost. |
| I3 | T2 hiding | S9 index text + T3 promotion | Hiding a tool adds an index line (~32 tok) and may promote its schema back. | qwen on: index 527 tok/turn = 8.6% of input. | Hiding saves less than it looks. |
| I4 | T9 tier `toolSchemaDetail` | T10 nested schemas | Compact (local) strips descriptions at every depth. Full (mid and above) keeps them, and nested descriptions are about 72% of the full wire here. | Rebuild: 45.7K compact vs 164.1K full chars for 43 tools. | The biggest per-tool cost is description prose on non-local tiers. |
| I5 | H4 compaction limit | T2 budget unit | Compaction subtracts `JSON.stringify(c.toolSchemas)`, the **kernel** ToolSchema JSON (`compact-history.ts:36-42`). The budget bills **wire tokens** (0d3319340). | 40 fixture Notion tools: kernel JSON 238,075 chars, so at a 32K window the message limit is `max(2000, 123,072 - 238,075 - sys)` = **2,000 chars**. With the 10 Notion tools qwen saw at turn 0 (58,350 kernel chars) the limit is 62K. `create-pages`: 20,214 kernel chars vs 2,347 compact wire. | Latent: any local run that shows a large MCP set (no index mode, a classified run, `disclosure: "full"`) compacts to the last exchange. Same defect class as the budget fix; the boundary was not fixed. |
| I6 | H1 latest result 35% + H2 older caps + T2 25% + S* | No joint cap | The parts can sum past the window. Only H4 (at 100%) and T11 (shed tools) react, both after the fact. | 01M8QY1A (cited in `capability.ts:100-110`): schemas took half the window, compaction cut to one exchange, and the model re-fetched. | Two units, six constants, no owner of the total. |
| I7 | T1/T2/T6/T7/meta offer, re-resolved every turn | Provider prefix cache | The tool list is the first bytes of the cached prefix (OpenAI, Anthropic). | The tool list was identical in only 19/39 (on) and 16/31 (off) consecutive gpt turn pairs, and 13/27 on qwen on. The ledger's 2026-11-10 census: lists change in 40% of runs. | Churn likely defeats caching. Unmeasured: see instrument gap G1. |
| I8 | X1 extra turns (guards, exit gate, verifier) | Schema re-send | Each extra tool-bearing turn re-sends the whole surface (~22K tok on gpt). | Corpus: re-sent turn-1 mass = 60.2% of input. Failure runs use 2.5x the tokens of success runs. | Turn count is a cost multiplier on schema mass. Withheld-tool turns (T12) already send 0 schemas. |
| I9 | H5 duplicate replay (re-paste full) | Loop detection, H2 preview caps | A replay re-pastes up to the recall budget, which can undo H2's preview. It is also what lets loop detection see a repeat as "answered". | 0.1% of corpus tokens; 0 in the A/B. | Not a cost problem. |
| I10 | H4 digests (87ab67ab3) | Re-research, recall (T7) | Digests keep facts so the model does not re-fetch. Recall is offered only when a ref is in the window. | Compaction fired in 0 A/B runs; stubs are 0.2% of corpus tokens. | Unexercised on this bench. |
| I11 | Guards and vetoes (tool-gate, evidence grounding) | Open-work guidance (e0504d129) | A veto counted as an open action leads to more guidance, then more turns. | A/B F3: `evidence-grounding-guard` listed as a failed action in gpt `on#2` (4.2 turns on report). | Correctness interaction with a cost side effect through I8. |

## 5. Designs

Every token figure below comes from `cf.ts` over the 15 on-arm runs per tier, using each tool's rebuilt wire size.

Rates:
- qwen schema chars per token: 3.9 (C9 4.04, fit 3.89).
- gpt-4o-mini, nested full schemas: 6.06 chars per token (measured at turn 0, on arm).
- gpt-4o-mini, flat schemas: 4.79 (measured, off arm). This rate is used for compact JSON, which is an **estimate**.

Index line: 32 tok (measured on qwen).

### D1. Need-sized schema allocator with compact-then-expand (recommended)

**What.** One function owns the `tools:` array's size on every tier and every disclosure mode. It has an **absolute** budget `B` in tokens, with a builder knob (for example `.withTools({ schemaBudget })`) and a default of about 4K. It fills by explicit priority:
1. The needed set at **full** schema: required, classified, used so far, discovered, the agent's own tools.
2. The relevance-ranked rest at **compact** schema (descriptions stripped, constraints kept) while they fit.
3. The rest as one index line each.

Withheld turns ship 0, as today. Compaction reads the allocator's spent tokens, which fixes I5.

**Replaces or deletes:**
- the window-proportional `TOOL_SCHEMA_SHARE` and its index-mode-only gating;
- the 4 per-tier `toolDisclosureMode` defaults (`index`/`hybrid`/`discover`), which become one behavior;
- `toolSchemaDetail`'s wire role. Description stripping becomes per-tool by need, not by tier;
- `discover-tools` registration in hybrid mode, because the index covers it;
- the separate `indexBudget` remainder;
- compaction's kernel-JSON `nonMessageChars`.

Net: about 5 levers removed, 1 added.

**Predicted tokens** (schema tokens per run, share of `think` input saved):

| Policy | qwen3:4b | gpt-4o-mini |
|---|---|---|
| Actual (on arm) | 12,992 | 80,509 |
| Compact for all, full for used (no hiding) | 16,972 (**+23% cost**) | 28,103 (**-60.9%**) |
| D1, B = 8K | 16,670 (+21%) | 26,327 (**-62.9%**) |
| D1, B = 4K | 12,548 (**-2.6%**) | 15,746 (**-75.2%**) |
| D1, B = 2K | 9,626 (-19.6%) | 11,160 (-80.6%) |
| Oracle: only tools the run called, full | 11,970 (-5.9%) | 10,278 (-81.6%) |

Reading: on gpt-4o-mini a 4K budget gets within 6pp of the oracle. On qwen the needed tools themselves are most of the cost (`create-pages` is 3.3K tok at full), so the local tier has little slack. Full-for-used on local *costs* tokens; there the expand step must stay compact unless an argument error asks for the full shape (C6).

**Pass-rate risk, evidence:**
- **For:** qwen at 30 tools and 4.6K schema tokens did no worse than 43 tools (9/15 vs 7/15). S0: 77.6-81% of schema chars are for tools never called. Promotion keeps hidden tools callable by name.
- **Against:**
  - The keyword ranker's recall@8 is 0.33, and the best offline ranker reaches only 0.65 (S1). A needed tool outside the needed set then depends on index promotion.
  - Eager named-family disclosure was REJECTED (grok-4 -30pp).
  - Prose-only mentions are uncallable on native FC: promotion must ship schemas.
  - Compact schemas on mid and frontier models are **untested**.
  - compactCallConstraints (+32pp, OPT-IN) shows that stripped constraints break calls, so compact must keep constraints.

**Ablation.**
- **Arms:** a single-commit arm (not a release delta): off = current HEAD, on = D1 with B=4K.
- **Tiers:** gpt-4o-mini, qwen3:4b, plus a Claude tier once credits exist (the haiku preflight shipped 41K schema tok on the on arm).
- **Tasks:** the 3 csf tasks, plus 3 H3 tasks with 10 or fewer tools as a no-regression check on small surfaces.
- **k:** 10 per cell, 360 runs, paired McNemar.
- **Primary:** accuracy and billed tokens.
- **Secondary:** first-call argument-error rate on the needed write tool, index-promotion calls, turns per run.
- **Gate:** the standard lift gate. Expect a token *reduction*, so the question is "no accuracy loss beyond noise at ≥50% fewer tokens on gpt".

### D2. Cache-stable prefix and turn accounting

**What.**
- (a) **Instrument first.** Record cached input tokens on `llm-exchange`, and stop hard-coding `cacheReadTokens: 0` in the bench report (`packages/benchmarks/src/context-starvation-ablation.ts:303`).
- (b) Make the tool list append-only within a run: the T5 semantics, applied to the D1 allocator's output, so the tools prefix is byte-stable.
- (c) Keep harness-forced turns tool-less (already true for T12).

**Replaces:** the `stableToolList` knob (it becomes the behavior) and per-turn re-ordering.

**Predicted.**
- Raw tokens: about 0.
- Priced input on gpt-4o-mini, if OpenAI caches the about-22K prefix on turns 2 and later at 50% price: about -34% of `think` input cost (2.6 of 3.6 turns x 95% prefix x 50%). On Anthropic (read at 10% of price) the cut would be larger.
- ~~This is an estimate: no cached count exists in any trace (G1).~~ **Void:** the traces carry cache counts, and later gpt turns already hit 88-95% (see the correction under Verdict).

**Risk:** stableToolList ablation 2026-11-10: -6.7pp (not significant), -6.5% tokens, OPT-IN. Accuracy is neutral within noise.

**Ablation:** after (a), off = D1, on = D1 + append-only list. Same tiers. The primary metric is priced tokens. Accuracy must not fall beyond noise.

**Rank 2:** it compounds with D1 and needs the instrument fix to be measurable at all.

### D3. One joint window allocator (schemas, latest result, older results, history, system)

**What.** One priority-ordered budget for the whole request.

**Replaces:**
- `recencyBudgetChars` (35%);
- the tier `toolResultPreserveBudget` table;
- the compaction valve's own limit arithmetic;
- the 25% share (if D1 has not removed it already).

**Predicted tokens on the recorded runs: about 0 beyond D1.** Compaction never fired in the A/B. Results are 3-21% of input, and their facts are mostly reused (in the A/B under 4% unused). Its value is correctness under pressure (the 01M8QY1A shape), not cost.

**Risk:** a rewrite of the assembly path, which has the deepest test surface in the kernel.

**Rank 3.** Take only the I5 unit fix now, inside D1. Revisit after a long-horizon bench shows starvation with D1 in place.

### D4. Pointer-not-paste for replays and stale results

**Measured ceiling:** replays + refusals + stubs = 0.4% of corpus `think` input. Results whose facts never recur are at most about 4.7% (34.8% x 13.6%, crude).

**Risk:** high. Evidence that leaves the window drove the re-research loop in 01M8QY1A, and the S2 digest spike found 37% of repeats happen with the value still in view.

**Rank 4: do not build for cost.** Revisit replays only as a loop-detection question (FM coverage OPEN #2).

## 6. Instrument gaps (they limit every number above)

| # | Gap | Effect | Owner |
|---|---|---|---|
| G1 | ~~`llm-exchange` has no cached-input count.~~ **Corrected:** the field exists (`response.cacheReadTokensIn`) and gpt traces carry it. Only the bench report hard-coded `cacheReadTokens: 0`. | The gate's "billed" equalled raw, and the A/B's `cacheHit 0.0%` was not a measurement. Fixed in the bench (§8). | harness-warden (done) |
| G2 | `llm-exchange` logs assistant tool calls as `[tool_use:name]` without arguments, and does not log tool-schema size. | Schema share after turn 0 is a residual upper bound. | kernel-warden (producer) |
| G3 | `projection-rendered` drops per-section chars (`think.ts:362` maps sections to names only). | Composition must be rebuilt from text. | kernel-warden |

## 7. Honest claims and confounds

- **Measured:** `tokensIn` per exchange, turn counts, tool lists per turn, tool-list churn, kernel-JSON vs wire sizes (rebuilt with each arm's code), compaction and replay counts.
- **Estimated:** the text chars-per-token rates (qwen fit; gpt-4o-mini 4.0 assumed), the schema residual (includes unlogged call arguments after turn 0), the used/unused split (proportional to rebuilt chars), the compact rate on gpt (4.79, from the flat off-arm schemas), every D1-D4 prediction, and the D2 cache saving.
- **A/B arms differ by 43 commits.** The attribution to f79093628 and to the budget/index rests on mechanism arithmetic (rebuilt per-tool sizes and index text in the trace), not on an ablation of single commits.
- **k=5 per cell.** The gpt turn-count half of the delta (+0.53 turns) is not attributable.
- **The corpus is uncontrolled.** Its tiers mix Cortex chat, benches and tests. The "mid/test" provider rows (73 turns) are excluded from the table and included in the pooled figures, where they are 0.1% of tokens. There is no Anthropic tier in the window.
- **The fact-reuse metric** matches literal numbers, ids and URLs only.
- **I5** is shown by arithmetic on the fixture tools, not by a recorded run at HEAD.

## 8. Instrument: per-call context attribution (trace schema + emission spec)

Owner decision "instrument, then D1". Cortex asked for the same record independently.

### Design: optional fields on `llm-exchange`, not a new event

One `llm-exchange` per call already joins the request, the real `tokensIn`, the cache count and the purpose. A separate `context-attributed` event would need a join key back to the exchange, and that join key is the missing `callId`. Optional fields keep one record per call with no join. Un-mediated calls (classifier, synthesis) still get `callId`, window and tool manifest from the wrapper. Only `context` needs the kernel.

**Honest-claims limit.** No provider reports tokens per section, only one input total per call. So section `tokens` carry `tokenSource: "estimate" | "tokenizer"`. The reader `apportionSectionTokens` scales the parts to the real `tokensIn` and labels the result `apportioned`. "Real tokens per section" (the Cortex ask) is not deliverable without a per-model tokenizer.

### Landed in `packages/trace` (uncommitted)

- `src/context-attribution.ts`: types `ContextAttribution`, `ContextSectionSize`, `ContextItemChange`, `ToolSchemaManifest`, `ContextWindowSize`, `TokenCountSource`, plus shape guards. Readers:
  - `exchangePurpose` returns `"unknown"` when absent.
  - `cachedInputTokens` returns `undefined` when unreported, never 0.
  - `apportionSectionTokens`.
  - `resolveToolSchemaBodies` walks back to the last exchange with the same hash.
  - `exchangeByCallId`.
- `src/events.ts`: on `llm-exchange`: `callId`, `promptPrefixHash`, `toolSurfaceHash`, `contextWindow`, `toolSchemas`, `context`. On `tool-call-start`/`-end` and `signal-rendered`: `llmCallId`. All optional; `REQUIRED_FIELDS_BY_KIND` is unchanged.
- `src/normalize.ts`: maps the new fields through a widened view and drops malformed values. **Fault fixed:** `promptPrefixHash`/`toolSurfaceHash` are published by `R/kernel/utils/diagnostics.ts:684-685` but normalize dropped them, so no trace ever carried the W2 prefix hashes.
- Tests: `tests/context-attribution.test.ts` (12). Old exchanges still parse and read.

### Emission spec (producers; trace reads them as soon as they are stamped)

Order: core-warden (types), then provider-warden (`traceContext`), then kernel-warden and tools-warden (emits). Trace needs no reordering: it reads the fields defensively.

| Field | Emit at | Change | Owner |
|---|---|---|---|
| `callId` | Allocate once per think call in `R/kernel/capabilities/reason/think.ts` before the signal stamp at `:635`. Pass it to `prepare-think-gateway-call.ts:297` (`traceContext`). Fallback allocation for un-mediated calls in `R/kernel/observable-llm.ts:245`. Publish at `R/kernel/utils/diagnostics.ts:669`. | Unique per call, so do not reuse `deriveRequestId` (`diagnostics.ts:523`): it collides when one iteration makes two calls of one kind. | kernel-warden. Type: `packages/core/src/types/events/harness-events.ts:418` (core-warden) and `packages/llm-provider/src/types.ts:605` `traceContext` (provider-warden). |
| `purpose` always present | None needed. `observable-llm.ts:267` stamps it on mediated calls, and the reader returns `"unknown"` otherwise. | Do not widen `LlmCallPurpose` with an "unknown" member. | none |
| `promptPrefixHash`, `toolSurfaceHash` | Already published (`diagnostics.ts:684-685`) | Now mapped by normalize. | harness-warden (done) |
| `contextWindow {tokens, source}` | `observable-llm.ts:228` (`resolveContextWindow`, `R/kernel/utils/context-window-fallback.ts:23`) | Return which input won: provider `resolvedParams`, `.withModel({numCtx})`, or the capability row. | kernel-warden |
| `toolSchemas {hash, tools[{name, wireChars}], bodies?}` | `R/kernel/capabilities/reason/prepare-think-gateway-call.ts:273`, from `wireTools` (exact wire JSON, after the head-truncation guard) | Hash the ordered bodies. Include `bodies` only when the hash differs from `state.meta.lastToolSchemaHash`, held beside `lastShippedTools` (`wire-facts.ts:26,120`). Keep it run-scoped in KernelMeta, never module state. Thread it via `traceContext`. | kernel-warden. `traceContext` type: provider-warden. |
| `context.sections` | Parts are built in `R/assembly/stages/system-prompt.ts:56` (environment, persona, tool reference, skills `:89`, goal), `think.ts:645` (driver, rationale, tool index), `think.ts:596-650` (guidance, sent as a trailing user message), `R/assembly/stages/volatile-tail.ts:36` (standing frame), and the wire messages at `prepare-think-gateway-call.ts:290` (task, history, tool results by role). | Record `chars` per part at the place that builds it, and do not re-derive from the joined string. `tokens` is chars over the tier's chars-per-token rate, with `tokenSource: "estimate"`. | kernel-warden |
| `context.changes` | dropped/compacted: `R/assembly/stages/compact-history.ts:90` (`recordCompaction`; `CompactionResult.droppedRefs`, `R/assembly/compaction.ts:78`). compressed: `think.ts:345` (projection `compressions`). spilled: `packages/tools/src/scratchpad-spill.ts:65` (`setScratchpadBounded`). | Spill must return the spilled key to the kernel so think can list it. Another warden is editing `compact-history.ts` for I5 now: sequence this after that lands. | kernel-warden; spill return: tools-warden |
| `response.cacheReadTokensIn` | Already carried end to end: providers (`anthropic.ts:825`, `openai.ts:597,952`, `gemini.ts:199`, `litellm.ts:228`), then `observable-llm.ts:288`. | No producer work. Ollama has no cache count, so the field stays absent. | none |
| `tool-call-start`/`-end` `.llmCallId` | `R/kernel/state/kernel-hooks.ts:138,190`; `R/kernel/capabilities/act/tool-observe.ts:650,753` | Think stores the producing call's `callId` on state, and act stamps it. Harness-initiated calls leave it absent. | kernel-warden. Types: `packages/core/src/types/events/core-events.ts:252,277` (core-warden). |
| `signal-rendered.llmCallId` | `think.ts:635`, `R/kernel/policy/run-posture.ts:178` | Needs the call's `callId` allocated before the stamp (see the first row). | kernel-warden. Type: `harness-events.ts:752` (core-warden). |

Overlap to retire once `toolSchemas` lands: `guard-fired{guard:"wire-request"}.toolsShipped` (`wire-facts.ts:104`) records the same names. Keep its provenance and drop the duplicate list.

## Reproduction

In `2026-12-01-context-economy-system-map/`:
- `wire.ts <arm>`: per-tool wire sizes, using each arm worktree's code.
- `rows.ts <runs.jsonl>`: rows per exchange.
- `agg.ts`: A/B tables (`ab-composition.txt`).
- `corpus.ts <dir> 14` then `cagg.ts`: the corpus (`corpus-composition.txt`).
- `cf.ts <runs.jsonl>`: the D1 counterfactuals (`counterfactual.txt`).

The arm worktrees and A/B traces live under `~/.cache/ra-ablation-csf/` and are not durable.
