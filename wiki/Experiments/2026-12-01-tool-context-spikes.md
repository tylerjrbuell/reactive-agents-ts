---
type: experiment
status: complete
created: 2026-12-01
tags: [experiment, spike, tool-context, tool-schemas, compaction, tool-retrieval, calibration, small-models]
---

# Tool-context spikes: S0 census, C9 token calibration, S1 retrieval recall, S2 digest census

Date: 2026-12-01. Read-only: no package code changed. These are the zero-token spikes (embeddings and token counts only) that [[2026-12-01-tool-context-designs]] asked for before anything gets built. Each spike states its gate before its result. Corpus: `~/.reactive-agents/traces`, files modified in the last 14 days (534 runs with an LLM exchange). Tool schemas were rebuilt at today's HEAD (`b9598021d`, which includes `87ab67ab3` and `535b4984e`) from the Cortex MCP cache (77 Notion tools) and the registered built-in and meta tools.

## Verdicts

| Spike | Gate | Result | Call |
|---|---|---|---|
| Budget check | Does `resolveToolSurface` trim the 34-tool and 77-tool Notion surfaces at 32K? | **Yes, too much.** The budget bills kernel `ToolSchema` JSON, which is 6.5x the compact wire. 30,768 budget chars ship about 4.8K wire chars (about 1.6K bonsai tokens, 5% of the window, not 25%). `notion-create-pages`, the tool the task needs, is hidden on turn 0 in both cases. | **Fix the unit** (escalate to the reasoning warden). Do not tune the 25%. |
| S0 utilization | Disclosure work is worth building if at least 80% of shipped schema chars go to tools never called in the run (the research's stated expectation) | 77.6% pooled over runs with 10 or more tools; 81.0% over runs with 25 or more tools. Median run ships 15 distinct tools and calls 2. Meta tools are 31% of all shipped schema chars. | **Borderline pass.** Pass for large surfaces (25 or more tools), where C1/C3 are aimed. |
| C9 calibration | Research: build regardless (correctness). Threshold added here, **after** the first model (qwen3:4b) was measured: build if any model is more than 15% off the 4 chars/token proxy | bonsai-2:27b: 3.26 chars/token on prose and 3.02 on schemas sent as `tools` (the proxy undercounts by 23% and 32%). qwen3:4b undercounts prose by 20%. cogito:8b is within 11%. | **Build**, but after the budget unit fix: the unit error is about 6.5x, the token error at most 1.3x. |
| S1 retrieval | Build C1 if the best ranker reaches recall@8 of at least 0.9 **and** beats keyword by at least 15pp | Best hand-intent recall@8 is 0.650 (BM25 + embedding fusion), +32.5pp over keyword. Best trace recall@8 is 0.533 (embeddings), +10pp. | **Don't build C1 as specified.** Fix the keyword namespace defect now. Re-spike "pinned locators + fused ranker" on fresh intents (post-hoc 0.85, below the gate). |
| S2 digest | Build C2 if a structural digest rescues at least 80% of the cases the current digest loses | 73/79 (92%) overall; 21/25 (84%) for identical repeats; 18/20 (90%) where the earlier result was absent from the prompt (the population compaction affects). | **Build, small and ablated.** The instrument favours the structural digest (see caveats). 37% of repeats happen with the value still in view, and no digest fixes those. |

## Budget check: does the 25% schema budget trim the Notion surface?

**Question (from the research doc):** the budget is `max(8000, (window - 2000) * 0.25 * 4)` = 30,768 chars at 32K. Today's compact wire for the 34 Notion tools plus web-search and crypto-price is 26,445 chars. Does the budget bite at all?

**Method:** call the real `resolveToolSurface` (`packages/reasoning/src/kernel/capabilities/reason/tool-surface.ts`) with `toolSchemaBudgetChars(32_768, PROJECTION_OUTPUT_BUDGET)`. Inputs are each bonsai run's turn-0 state: augmented set and order from the trace's `tool-surface-resolved` reasons; task, allowlist and `index` disclosure from `run-started`; no classification. Kernel schemas are built the way the runtime builds them: `mcpInputSchemaToParameters` plus the `tool-service.ts` MCP registration, then `toKernelToolSchema`. Wire sizes come from think.ts's `toWireTool` rule (`buildWireParameterSchema`, `compactToolDescription`, compact profile).

| Run | Augmented | Kernel chars | Compact wire chars | Visible with budget | Visible kernel / wire chars | `create-pages` visible |
|---|---|---|---|---|---|---|
| `01M8QY1A` (34 Notion + 2 built-ins + meta) | 39 | 171,149 | 26,445 | 10 | 30,281 / 4,754 | no |
| `01M8R0KGSD` (77 Notion + web-search + meta) | 81 | 331,649 | 60,134 | 10 | 30,743 / 4,754 | no |

Findings:

1. **The budget bites, in a unit the wire does not use.** `schemaChars` (`packages/reasoning/src/assembly/capability.ts:132`) is `JSON.stringify` of the kernel `ToolSchema`. That object carries full descriptions (which the compact profile strips from the wire). For MCP parameters it carries the nested schema twice, once in `items` and once in `jsonSchema` (`notion-create-pages`, parameter `pages`: 4,603 + 4,680 chars). `create-pages` is 20,254 kernel chars against 2,347 compact wire chars. The research doc's "does not bite" compared the budget to wire chars, so its arithmetic was right for the wrong unit. kernel-warden's probe and run `01M8R0KGSD` were right that it bites.
2. **It overshoots by about 5x.** The intent is 25% of the input budget (about 7.7K tokens). What ships is 4,754 wire chars: about 1.6K tokens at bonsai's measured 3.02 chars/token for tool schemas (C9), about 5% of the window. Without the budget, the 34-tool surface is about 8.8K bonsai tokens (27% of the window), so a wire-unit budget would trim it only slightly. The 77-tool surface is about 19.9K tokens, and a wire-unit budget would trim it hard, as it should.
3. **The fill is catalog order, so the needed tool loses.** `fitSchemaBudget` (`tool-surface.ts:705`, `fillWithinChars` at `:731`) adds keyword-relevant tools in catalog order and skips any tool that does not fit. Every Notion tool counts as keyword-relevant (finding 4), so small tools early in the catalog win. `create-pages`, the largest and the one the task needs, never fits. `indexBudgetChars` leaves 487 and 25 chars, so the index cannot promote it either. In run `01M8R0KGSD` it first became visible on iteration 3.
4. **The keyword heuristic is defeated by namespace-in-slug names.** `filterToolsByRelevance` (`packages/reasoning/src/kernel/capabilities/attend/tool-formatting.ts:352-377`) matches namespaced tools only on their "distinctive" slug parts, to stop "GitHub" from marking every `github/*` tool. Notion's slugs repeat the server name (`notion/notion-search`), and `notion` is not in `GENERIC_SLUG_TOKENS`. So any task that says "Notion" marks all 77 tools primary. Measured: 8 of 20 hand intents and 13 of 20 trace queries give 77 primary tools. Fix: a slug part equal to the namespace is not distinctive.
5. **Reproduction fidelity.** Today's code reproduces `01M8R0KGSD`'s turn-0 visible set except for 2 tools: today it shows `download-attachment` and `download-skill`, and the run showed `restore-pages`. The run (00:17) predates `535b4984e` (00:29, the MCP `$ref` resolution change), which changed schema sizes, and the greedy fill is size-sensitive. `01M8QY1A` predates the budget, so its trace shows the old surface (all 39 tools "allowed-floor").

## S0: schema-utilization census

**Gate (stated before the result):** the research doc expected 80-90% of schema tokens to go to tools that are never called. The gate is at least 80% unused for disclosure work (C1, C3, C6) to be worth building.

**Method:** for every run with an LLM exchange, take `toolSchemaNames` from each `llm-exchange` (classifier calls excluded) and the tools in `tool-call-start`. Each slot is sized as today's wire: compact on the local tier, full otherwise. A tool counts as "used" in every turn of a run if the run ever calls it. That is generous to utilization, so the unused share is a lower bound. 155 runs had at least 10 tools on some turn; 142 of those have every tool size known. The other 13 used MCP servers whose schemas are not cached.

| Population | Runs | Shipped chars used by called tools | Unused |
|---|---|---|---|
| 10 or more tools, pooled | 142 | 22.4% (domain tools only: 19.7%) | 77.6% |
| 10-14 tools | 64 | 29.8% | 70.2% |
| 15-24 tools | 12 | 29.7% | 70.3% |
| 25 or more tools | 66 | 19.0% | 81.0% |

- Per-run utilization: p10 0%, p50 21.5%, p90 35.6%. Median run: 15 distinct tools shipped, 2 called.
- **Meta tools are 31% of shipped schema chars** (all 534 runs): 5.9M of 19.1M chars, and 1,331 of 5,695 meta turn-slots called a meta tool. `request_user_input` shipped on 1,324 turn-slots and was called on 21. It costs 879 compact or 2,052 full chars each turn. `todo` costs 501 compact or 2,161 full and is called often. This is a cheap, separate lever, which is C6's territory. It needs no retrieval.
- Caveat: sizes are today's wire. Older runs shipped larger schemas (before `f79093628`, `87ab67ab3` and `535b4984e`), so absolute chars are understated. Shares are what matter here.

**Call:** borderline. At 77.6% overall the gate is narrowly missed. At 81% on 25 or more tools it passes, and that is the surface C1 and C3 target. The meta-tool share is the larger and cheaper lever: offering `request_user_input` and similar tools only when their precondition holds (the `META_OFFER_PRECONDITIONS` pattern already exists) is worth a spike of its own.

## C9: chars per token per local model

**Gate:** the research says build regardless; it is correctness work. The 15% threshold was added after qwen3:4b was measured, so it is not a pre-registered gate.

**Method:** Ollama `/api/chat`, `num_predict: 1`, `think: false`, `num_ctx: 32768`, `temperature: 0`. Each count is a `prompt_eval_count` delta against a 2-message baseline. Prose is a real bonsai turn (system prompt plus messages, 6,151 chars: markdown, tool results, prose). The schema is today's compact Ollama wire for the 36 domain tools plus `todo`, `activate-skill` and `request_user_input` from `01M8QY1A` (27,655 chars). The schema is sent once as text in the user message and once as the `tools` parameter, which the chat template renders.

| Model | Prose chars/token | Schema as text | Schema as `tools` | Proxy error (prose / tools) |
|---|---|---|---|---|
| bonsai-2:27b | 3.26 | 4.02 | **3.02** | undercounts 23% / 32% |
| qwen3:4b | 3.32 | 4.02 | 4.04 | undercounts 20% / about 0% |
| cogito:8b | 3.60 | 4.18 | 4.22 | undercounts 11% / overcounts 5% |
| mimo-v2.6 | not measured (a bench was running) | | | |
| gemma4:e4b | not measured (a bench was running) | | | |

Zero-token cross-check from traces: `tokensIn` against assembled chars (system prompt plus messages plus rebuilt wire tools). Tool-heavy turns are confounded, because older runs shipped larger schemas than the rebuild (bonsai's p50 of 2.23 is too low for that reason). On turns with no tools: mimo-v2.6 2.83 (n=109), gemma4:e4b 3.39 (n=26), qwen3:4b 3.39 (n=7), bonsai-2:27b 2.78 (n=5). mimo is the furthest from 4 of any local model, a 41% undercount.

Findings: the same JSON costs bonsai 33% more tokens as `tools` than as text, because its template re-renders tool definitions. A per-model calibration must therefore measure each content class separately (prose, tool results, tools), not one ratio. **Call: build C9**, storing per-class ratios in the existing calibration path, after the budget unit fix. A 1.3x token error matters less than a 6.5x unit error.

## S1: offline tool-retrieval recall (77 Notion tools)

**Gate (from the research, before results):** build C1 only if the best ranker reaches recall@8 of at least 0.9 and beats keyword by at least 15pp.

**Method.** Two gold sets, each n=20:
- *Hand intents:* 20 requests written with their gold tools (the tools a correct run needs, usually the locator plus the actor) before any ranker was scored.
- *Trace gold:* the current user message (text after `--- Current message ---` in chat runs) mapped to the Notion tools that run called successfully. One row per distinct (message, tool set), from 21 runs. The trace gold includes exploratory calls (`list-recent-pages`, `get-users`), and several messages are bare follow-ups ("retry", "Rename the notion page") whose target lives in the conversation, so this set is pessimistic for any ranker keyed on the message.

Rankers:
- *keyword:* the real `filterToolsByRelevance`, primary then secondary, each in catalog order.
- *BM25:* over slug words (weighted 3x) plus description.
- *embed:* `nomic-embed-text` (pulled locally; nothing new pulled), with `search_document`/`search_query` prefixes.
- *RRF:* reciprocal-rank fusion of BM25 and embed, k=60.

| Ranker | Hand recall@5 | Hand recall@8 | Hand all-gold@8 | Trace recall@5 | Trace recall@8 | Avg top-8 wire chars |
|---|---|---|---|---|---|---|
| keyword | 0.175 | 0.325 | 2/20 | 0.433 | 0.433 | about 5.2K |
| BM25 | 0.550 | 0.550 | 7/20 | 0.275 | 0.463 | about 8.6-9.5K |
| embed | 0.525 | 0.600 | 7/20 | 0.233 | 0.533 | about 6.8-8.1K |
| RRF (BM25 + embed) | **0.625** | **0.650** | 8/20 | 0.425 | 0.471 | about 8.5-9.2K |
| *post-hoc:* pin `search` + `fetch`, then RRF | 0.700 | 0.850 | 16/20 | 0.608 | 0.683 | about 8.4-10.6K |

- Gate: hand 0.650 < 0.9 (+32.5pp over keyword); trace 0.533 < 0.9 (+10pp). **Fail.**
- Misses are dominated by locator tools (`search`, `fetch`). A write intent ("move X under Y", "add a column to the tasks DB") rarely mentions the lookup it needs first. Pinning a server's locator tools ahead of the ranker lifts hand recall@8 to 0.85. That variant was designed after seeing the misses, so it is a hypothesis, not a pass.
- Keyword is the weakest ranker on hand intents because of the namespace defect (budget finding 4). It scores higher on the trace set only because `search`, `fetch` and `memory-search` sit early in the catalog and the crypto task names Notion.
- Not tested: synthetic-query expansion (needs LLM generation) and a second MCP server.

**Call:** don't build C1 as specified. Next: (a) fix the keyword namespace defect, a correctness bug that is cheap with or without C1; (b) re-spike "locator floor + fused ranker" on a fresh, held-out set of 20 or more intents across two servers, with the same gate; (c) for chat follow-ups, rank on the conversation and keep the previous turn's used tools (`6eadb3503` already carries discovered tools across turns).

## S2: repeated-call digest census

**Gate (from the research, before results):** build C2 if a structural digest rescues at least 80% of the cases the current digest loses.

**Method.** A *repeat* is a domain tool call B with an earlier successful call A to the same tool in an earlier iteration, with either identical arguments (canonical JSON) or near-identical ones (word Jaccard of 0.6 or more). Meta tools are excluded. Repeats with a write call between A and B are excluded as legitimate re-reads (8 cases). For each repeat the script measures:
- *Visibility:* the share of A's facts present in the prompt of the exchange that emitted B. Facts are URLs, UUIDs, 32-hex ids, and numbers with a decimal point or 3 or more digits, excluding years.
- *Needed:* A's facts that later calls' arguments or the final output use.
- *Current digest:* the `compaction.ts` `digestLine` rule (`:154`; it is not exported, so the rule is copied): whole when 400 chars or less, else the first 120 chars. The digest budget is assumed to be available, which favours the current digest.
- *Structural digest:* each fact with up to 24 chars of left context, deduplicated, capped at 400 chars, which is the cost of a small result kept whole.

| | Count |
|---|---|
| Runs scanned / domain calls | 540 / 1,749 |
| Runs with a repeat / repeat cases | 84 / 451 (336 near, 115 identical) |
| No write between | 443 |
| A fully visible when B was emitted | **166 (37%)** |
| A partly visible / absent | 104 / 173 |
| Not fully visible, with a needed fact identified | 115 |
| Current digest keeps all needed facts | 36 |
| Current digest loses some | 79 (25 runs, 8 models) |
| **Structural digest keeps all of them** | **73/79 = 92%** |

Robustness: identical-only 21/25 (84%). A absent from the prompt (compaction-dropped, the population the digest affects) 18/20 (90%). Partly visible (preview-truncated) 55/59. Excluding the largest run (17 cases): 59/62. Run-level: 22/25 runs fully rescued. Loss cases are mostly `web-search` (47) and `umami/get_website_traffic` (19). Their results are 778 chars at p50 and 1,021 at p90: just over the 400-char "keep whole" line, with the needed figures past the 120-char head.

Caveats, all load-bearing:
- **The instrument favours the structural digest.** "Needed" and the structural digest use the same fact pattern, so a structural digest keeps a needed fact whenever its facts fit in 400 chars. This shows the digest would carry the values. It does not show the model would use them (labels may be too thin to read "BTC $102,504"). Only a replay or ablation answers that.
- **The motivating bonsai case is invisible here.** Its crypto prices changed between calls (A's numbers are not B's numbers), so no needed fact can be identified. Its result is 315 chars, which today's digest keeps whole: `87ab67ab3` already covers that loop.
- **37% of repeats happen with the value in view.** That is repetition behaviour (`umami/get_website_metrics` 78 times, `web-search` 56 times), not context loss, and no digest addresses it.
- Small population: 79 loss cases from 25 runs. Nearly all predate `87ab67ab3`, so "current digest" is counterfactual.

**Call:** the gate passes, so build C2 narrowly: in `digestLine`, a result over 400 chars gets a structural line (facts with context, capped at 400) instead of the 120-char head. Then run the ablation gate on 2 or more tiers, measuring repeat-call rate and accuracy. Rolling observation masking (the other half of C2) is not supported by this spike.

## What to dispatch (owner: reasoning / kernel warden)

1. **Budget unit (highest value):** bill the schema budget on the wire projection that ships, compact or full by profile, not on kernel `ToolSchema` JSON. Anchors: `packages/reasoning/src/assembly/capability.ts:132` (`schemaChars`), `packages/reasoning/src/kernel/capabilities/reason/tool-surface.ts:558` (`overBudget`) and `:705` (`fitSchemaBudget`); the tool-index promotion cap uses the same unit. Pin: a real Notion `create-pages` kernel schema is at least 8x its compact wire, and the 34-tool surface at 32K ships about 25% of the input budget, not 5%.
2. **Fill order:** inside the budget, place tools by relevance rank, not catalog order with skip-if-not-fit. A needed large tool must not lose to small unrelated ones.
3. **Keyword namespace defect:** `tool-formatting.ts:369`. A slug part equal to the tool's namespace is not distinctive.
4. **Meta-tool offer gating:** `request_user_input` costs 879-2,052 chars per turn and is called in 1.6% of its slots. Spike it under `META_OFFER_PRECONDITIONS` first.
5. Then C9 (per-class token ratios) and C2 (structural digest line), each through the ablation gate.

## Reproduction

The scripts live in the session scratchpad (`…/scratchpad/tcs/`: `lib.ts`, `budget.ts`, `s0.ts`, `gold.ts`, `s1.ts`, `s2.ts`, `c9.ts`, `c9-trace.ts`), which is not durable. They import package `src` by absolute path: real `resolveToolSurface`, `toolSchemaBudgetChars`, `filterToolsByRelevance`, `buildWireParameterSchema`, `compactToolDescription` and `mcpInputSchemaToParameters`. The MCP cache is a read-only copy of `cortex.db`. Ollama calls were short and sequential, and the script refuses to run while a bench is active.
