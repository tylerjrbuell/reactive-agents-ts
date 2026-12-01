---
type: research
status: active
created: 2026-12-01
tags: [research, tool-context, mcp, context-engineering, small-models, tool-retrieval]
---

# Tool-context starvation on small windows: state of the art and candidate designs

Date: 2026-12-01. Read-only research. Scope: tool schemas, tool results and history competing for a small (32K) window on a local model with many MCP tools (case: trace `01M8QY1A1FV32WYG3PXK4KHGF1`, bonsai-2:27b, 40 tools, 34 of them Notion).

Notation: **[F]** = cited fact (source linked), **[R]** = fact read from this repo (path given), **[I]** = my inference or estimate. Estimates are labeled as such; none of them is measured.

---

## 0. Baseline after the shipped fixes (what the candidates must beat)

- [R] Compact profile now strips `description` at every depth (`packages/reasoning/src/kernel/capabilities/reason/wire-parameter-schema.ts`). Measured on bonsai's 34 Notion tools: 11,732 to about 8,250 bonsai tokens; 24,803 chars (`wiki/Research/Harness-Reports/2026-12-01-mcp-schema-token-cost.md`, the commit `4b5c88cb9` doc).
- [R] Schema budget = `max(8000, (window - outputBudget) * 0.25 * 4)` chars (`packages/reasoning/src/assembly/capability.ts:111-129`). For a 32,768 window this is roughly 28-31K chars.
- [I] So on the 40-tool case the budget probably does **not** bite: 24.8K chars of Notion schemas plus 6 small tools fit under it. Turn-1 schema cost stays near **8K bonsai tokens (about 25% of the window)** after the fixes. This needs one check on a real run, but the arithmetic is simple.
- [R]/[I] The chars/4 estimator underbills bonsai: the same doc measured bonsai at 3.0-3.3 chars/token. A "25% of window" char budget is therefore about 31-33% of the window in bonsai tokens.
- [R] Budget fill order (`tool-surface.ts:705-745`, `fitSchemaBudget`): needed set first, then keyword-relevant tools in **catalog order** (not score order). With no relevant domain tool, domain tools fill in configured order. Index promotion (`tool-index-disclosure.ts`, `cappedHiddenTools`) also fills in universe order.
- [R] Relevance is a keyword/synonym heuristic (`attend/tool-formatting.ts:329`, `filterToolsByRelevance`). `discover-tools` uses a keyword scorer too (`packages/tools/src/skills/discover-tools.ts`). There is no embedding-based tool retrieval anywhere, although `LLMService.embed` exists and memory uses it.
- [R] Compaction fires only at the full window (`window * 4` chars) as a last resort (`capability.ts` doc on `recencyBudgetChars`; `assembly/compaction.ts`). Digests keep results of 400 chars or less whole; larger ones keep the first 120 chars on one line.
- [R] Older tool results already become preview + ref above `toolResultPreserveBudget` (local 1200 chars) in `assembly/stages/project-results.ts`.
- [R] Prior negative or neutral evidence in this repo:
  - `stableToolList` (prefix-stable tool list, the Manus idea): OPT-IN, no lift on 3 tiers (`wiki/Research/Ablations/2026-11-10-stable-tool-list-ablation.md`).
  - Eager "named-family" disclosure (all `umami_*` tools on turn 0): REJECTED, grok-4 at -30pp (`tool-surface-family.test.ts` header).
  - Prose-only tool mentions are uncallable on native FC, which gave 0% solved (`tool-index-disclosure.ts` doc, 2026-08-19).
- [R] code-action strategy exists (`packages/reasoning/src/strategies/code-action.ts` + `code-action/`): Worker sandbox, tools bound as TS ambient functions. **Gap found:** `code-action/tool-binding.ts:toTsType` renders `array` as `unknown[]` and `object` as `Record<string, unknown>`. Nested MCP shapes are therefore lost in code-action, the same defect class f79093628 fixed for FC.
- [R] The Ollama provider already supports `format`-constrained forced tool calls (`packages/llm-provider/src/providers/local.ts:402`, `:949-1030`).

---

## 1. State of the art (cited)

### 1.1 Deferred loading / tool search (vendor APIs)
- [F] Anthropic Tool Search Tool: tools marked `defer_loading` are invisible until a regex/BM25 search returns `tool_reference`s, which expand into full definitions. Advice: keep 3-5 most-used tools non-deferred; use it above ~10K tokens of definitions or 10+ tools. Reported numbers: a 58-tool / 5-server setup is ~55K tokens; with search ~8.7K total (85% less). MCP-eval accuracy: Opus 4 49%→74%, Opus 4.5 79.5%→88.1%. Sources: https://www.anthropic.com/engineering/advanced-tool-use, https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
- [F] Anthropic Programmatic Tool Calling: Claude writes code that calls tools; intermediate results stay in the sandbox. Tokens 43,588→27,297 (-37%) on complex research tasks; GIA 46.5%→51.2%; knowledge retrieval 25.6%→28.5%. Tool Use Examples: 72%→90% on complex params (internal). Same source.
- [F] Anthropic "Code execution with MCP": MCP servers as a file tree of TS tool files that the agent lists and reads on demand, or a `search_tools` call with detail levels (names only up to full schema). Reported 150,000→2,000 tokens on a Drive→Salesforce workflow; the article does not itemize the total. Stated cost: sandboxing, resource limits and monitoring. https://www.anthropic.com/engineering/code-execution-with-mcp
- [F] OpenAI: "keep the number of initially available functions small", evaluate with different counts; tool search defers rarely used tools; aim for <10 functions per namespace; `tool_search` only on gpt-5.4+. https://developers.openai.com/api/docs/guides/function-calling, https://developers.openai.com/api/docs/guides/tools-tool-search
- [F] Gemini/Vertex: hard cap 128 function declarations; descriptions recommended. No official 10-20 guidance found. A third-party benchmark (FullStory) saw Flash Lite break down past ~13 tools while Gemini 3 Flash held up to 100. https://ai.google.dev/gemini-api/docs/function-calling, https://www.fullstory.com/blog/benchmarking-geminis-tool-calling-limits/

### 1.2 Code Mode
- [F] Cloudflare Code Mode: MCP tools converted to a TS API (`declare const codemode`, input interfaces from schema, doc comments). The model gets one "write code" tool; code runs in a fresh V8 isolate with no network; tool calls are RPC bindings back to the host; output returns via `console.log`. **No accuracy or token numbers in the original post.** https://blog.cloudflare.com/code-mode/
- [F] Cloudflare API MCP server: two tools, `search(code)` over the OpenAPI spec object and `execute(code)`. ~1,000 tokens for 2,500+ endpoints versus ~1.17M as plain tools (the post also says "over 2M", which is inconsistent). No accuracy metrics. https://blog.cloudflare.com/code-mode-mcp/

### 1.3 Tool retrieval literature
- [F] RAG-MCP (arXiv 2505.03275): vector-index retrieval over MCP descriptions, inject only the selected server's schema. Accuracy 43.13% vs 13.62% (all in prompt), prompt tokens 1,084 vs 2,134. qwen-max base model; one task family (web search). Stress test: success >90% when the target sits in the first ~30 positions and failures dominate beyond ~100 (qualitative only). https://arxiv.org/abs/2505.03275
- [F] MCP-Zero (arXiv 2506.01056): the model emits its own tool request; two-stage retrieval (server, then tool); iterative. Claims 98% fewer tokens over ~3,000 tools. ETOM (arXiv 2510.19423) could not find details of the iterative step. https://arxiv.org/abs/2506.01056
- [F] ToolRet (arXiv 2503.01763, ACL Findings 2025): IR models are poor at tool retrieval; the best is NV-Embed-v1 at nDCG@10 = 33.83 over a 43K-tool corpus. Retrieved instead of oracle tools drops GPT-3.5 pass rate 62.0%→50.6% on ToolBench-G1. https://arxiv.org/abs/2503.01763
- [F] Re-Invoke (arXiv 2408.01875, EMNLP Findings 2024): index each tool by LLM-generated synthetic queries; extract intents from the user query at runtime. +20% relative nDCG@5 single-tool, +39% multi-tool, training-free. https://arxiv.org/abs/2408.01875
- [F] Tool2Vec (arXiv 2409.02141): represent a tool by the mean embedding of queries that used it, which closes the query/description gap. https://arxiv.org/abs/2409.02141
- Background, not re-verified this session: Gorilla (arXiv 2305.15334) retriever-aware training; ToolLLM (arXiv 2307.16789) trained API retriever.

### 1.4 Tool count and small models
- [F] "Less is More" (arXiv 2411.15399, DATE 2025): limiting visible tools on edge models improves function-calling success. Execution time up to -70%, power up to -40%. https://arxiv.org/abs/2411.15399
- [F] LongFuncEval (arXiv 2505.10570): catalogs from 8K to 120K tokens cut accuracy 79-94% for Mistral-Large / BitAgent-8B / R1-Distill-32B, versus 11-14% for GPT-4o. Long tool responses (10K→80K) degrade 30-91% for open models. Lost-in-the-middle and recency effects. https://arxiv.org/html/2505.10570v1
- [F] Alibaba Cloud (arXiv 2607.15593): expose-all falls 92.4% (15 tools) → 78.2% (640 tools) on ToolBench; retrieve-then-select holds up better. MTU-Bench and TaskBench show similar trends. https://arxiv.org/pdf/2607.15593
- [F] "When Tools Look Alike" (NeurIPS 2026 listing): at a fixed 5 tools, semantic similarity among candidates alone lowers accuracy. Many MCP servers (Notion's `list-*-pages`, `get-*`) are exactly such near-duplicates. https://neurips.cc/virtual/2026/158000
- [R] Repo prior report: an adaptive shortlist of ~7 tools matched 50-tool coverage (arXiv 2605.24660, cited in `wiki/Research/Harness-Reports/2026-11-10-tool-surface-leading-practice.md` E2).
- Thin spot: there is little peer-reviewed data for 7-30B local models in particular. Most curves are for 8B fine-tunes or frontier models.

### 1.5 Compact schema renderings
- [F] TSCG (arXiv 2605.04107, single-author preprint): a deterministic compiler from JSON Schema to compact structured text with 8 operators. 52-57% token savings. Phi-4 14B 0%→84.4% accuracy at 20 tools and 90.3% at 50. +5.0pp on heavy production MCP schemas (~10.5K tokens); gains saturate on light catalogs. **Treat the accuracy numbers as unreplicated.** https://arxiv.org/abs/2605.04107
- [F] TOON/TRON vs JSON (arXiv 2605.29676): tool schemas compress up to 23% and tool results up to 32%. Tool *calls* show no net saving because of parse failures. https://arxiv.org/html/2605.29676
- [F] No controlled study found that compares TypeScript signatures with JSON Schema at fixed information content. Typia's 6.75%→100% claim is a vendor harness with validate-and-retry, not a format comparison. https://typia.io/blog/function-calling-harness

### 1.6 Context engineering: history and results
- [F] JetBrains "The Complexity Trap" (arXiv 2508.21433): plain observation masking (replace old tool outputs with a placeholder) matches LLM summarization's solve rate at about half the cost of the raw agent. Observations are ~84% of an average SWE-agent turn. A hybrid saves a further 7-11%. Only tested on SWE-agent / SWE-bench Verified, mostly with large models. https://arxiv.org/abs/2508.21433, https://blog.jetbrains.com/research/2025/12/efficient-context-management/
- [F] Anthropic "Effective context engineering": compaction, structured note-taking outside the window, tool-result clearing; aim for "the smallest set of high-signal tokens". https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- [F] Manus: KV-cache hit rate is the key production metric; keep the prefix stable and context append-only; mask tool logits through a state machine rather than removing tools; use prefix-grouped names (`browser_*`). Single-author practitioner account. https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus
- [F] Ollama and llama.cpp reuse KV for a shared prefix while the model is loaded. Changing `num_ctx` can force a reload. Ollama does not report cached-token counts reliably (use `prompt_eval_duration`). llama.cpp `cache_prompt` defaults true, but chat-template quirks around tool calls and SWA/hybrid models can force full reprocessing. Sources are secondary: https://leanpub.com/read/ollama/prompt-caching, https://github.com/ggml-org/llama.cpp/discussions/13606, https://www.vincentschmalbach.com/why-llamacpp-reprocesses-the-whole-prompt-after-every-tool-call-and-how-to-keep-the-kv-cache-warm/
- [R] In this repo, prefix stability alone showed no lift (stableToolList ablation). Its cache effect was never measured on a churning local tier, per the ablation's own "Not proven" section.

### 1.7 MCP gateways
- [F] MetaMCP: aggregate servers into namespaces, enable or disable per tool, rename per namespace. https://raw.githubusercontent.com/metatool-ai/metamcp/main/README.md
- [F] mcp-proxy (Rust): namespace prefixing, capability filtering, hot reload. Some gateways expose ~3 meta tools and fetch schemas on demand. https://docs.rs/crate/mcp-proxy/0.3.1/source/docs/architectures.md, https://pypi.org/project/mcp-gway/
- [I] Gateways relocate the problem (fewer, merged tools) but bring no new selection mechanism. The ideas worth taking are namespacing and per-tool enablement, and the framework already has allowlists.

---

## 2. Candidate designs

Savings are versus the post-fix baseline: about 8.2K bonsai tokens of schema per turn, plus history. All savings are **[I] estimates** unless marked.

### C1. Relevance-ranked schema budget with hybrid retrieval (BM25 + embeddings + synthetic queries)
- **Mechanism.** Replace "keyword-relevant in catalog order" with a ranked list.
  - Score each tool against the task and the latest user/assistant intent: BM25 over name + description + parameter names, fused (RRF) with an embedding score.
  - Index each tool by its description plus K synthetic queries (Re-Invoke). Generate them once per MCP server version, cache them by schema hash, and optionally enrich with Tool2Vec-style "queries that used this tool" from run history.
  - Fill the budget in score order. Then **lower** the local-tier budget to a top-k shape: about 5-8 full schemas plus the name/one-line index for the rest.
  - Re-rank each turn only when the intent changes (new user turn, or a discover call), so the wire list stays mostly stable.
  - `discover-tools` uses the same ranker.
- **Saving.** About 6 full Notion schemas (median ~350 chars; worst ~2.4K) plus 34 index lines at ~25 tokens: roughly 1.5-2.5K tokens against 8.2K. That is **~5.5-6.5K tokens/turn (~70-80%)**.
- **Accuracy evidence.**
  - Positive: RAG-MCP 13.6→43.1%; Anthropic tool search +25pp (Opus 4); "Less is More"; LongFuncEval catalog-size curves; repo E2 (7-tool shortlist).
  - Negative: ToolRet shows off-the-shelf embedders are weak (nDCG@10 ≤34), and retrieved-vs-oracle costs ~11pp. Recall@k is therefore the risk, and hybrid + synthetic queries is the known mitigation.
  - Mitigating fact: misses still resolve. A listed tool called by name heals against `universe` [R], so a retrieval miss costs one turn, not the task.
- **Fit.**
  - Ranker: a new pure module next to `filterToolsByRelevance` (reasoning, `attend/`). `fitSchemaBudget` and `cappedHiddenTools` take scores instead of a set.
  - Embeddings: `LLMService.embed`.
  - Cache: the existing SQLite memory store, or a sidecar keyed by schema hash, populated at MCP registration (`packages/tools/src/mcp/`).
  - No LLM cost on the hot path. Synthetic queries are a one-time, optional cost.
- **Domain-neutrality.** Uses only name, description and parameter names; no server-specific rules.
- **Risks.**
  - An embedding model must be present; fall back to BM25 when it is not.
  - Churn of the wire list hurts the KV cache; mitigate with intent-gated re-ranking.
  - Repeats the family-disclosure failure if k is too high on turn 0.
  - Changes the default surface, so the ablation gate is mandatory.
- **Zero-token spike (S1).** Offline retrieval eval.
  - Gold set: (task text → tools actually called successfully) from recorded traces (Cortex DB runs, `wide-metric`, `umami-explore`, H3) plus 20-30 hand-written intents over the cached 77 Notion tools and one or two other servers (umami, GitHub).
  - Arms: current keyword scorer; BM25; `nomic-embed-text` via Ollama; fused; fused + synthetic queries (that arm costs a one-time small-model call, so run it last).
  - Report recall@5, recall@8 and the schema chars at k.
  - Embedding calls are local compute and spend no LLM tokens.
  - Decision rule: build only if fused recall@8 ≥ 0.9 and beats keyword by ≥15pp.

### C2. Structured fact digest + rolling observation masking ("state, not transcript")
- **Mechanism.** Two changes, both deterministic.
  - (a) Mask older tool results proactively: keep the last N exchanges raw, and replace older results with their digest at a **fixed** share (e.g. history over 40% of the window), not only at 100%. This is JetBrains-style masking.
  - (b) Make the digest structural rather than head-truncated. For JSON results, walk the value and keep identifier-like and scalar leaves: keys matching `id|key|url|name|title|status|date|price|count`-like *shapes*, chosen by value type (UUIDs, URLs, ISO dates, numbers, short strings), not by domain names. Emit them as `path=value` lines up to a cap. For text, keep the first sentence plus extracted numbers and quoted entities.
  - Re-render the digests as one "Known facts (from earlier tool results)" block in the volatile tail, deduplicated by (tool, args-hash). An identical call repeated later is answered in the guidance with "you already have: …".
- **Saving.**
  - History side: on a 15-turn run with ~1.2K-char older results [R], masking past N=3 saves roughly 1-3K tokens/turn in the second half of the run.
  - The larger, unmeasured win is **avoided re-fetch turns**: the bonsai trace made 6 price calls [R: commit 87ab67ab3]. Each avoided turn saves a whole prompt (~10-13K tokens).
- **Accuracy evidence.**
  - JetBrains: masking ≥ summarization at half the cost (large models, SWE-bench).
  - LongFuncEval: long responses degrade 8B models by 69-91%.
  - Anthropic note-taking guidance.
  - The direct evidence for small models is the repo's own trace (re-fetch loop after compaction), which is n=1.
- **Fit.**
  - (a) A threshold in `compactHistoryStage` / `compaction.ts`. The capability doc already names "proactive earlier compaction" as a tracked behavioral change.
  - (b) Replaces the head-120 digest inside the same stub (`compaction.ts` digest bounds).
  - Facts block: `volatileTailStage`.
  - Dedup hint: `PendingGuidance` (pitfall 9), not a stray user message.
  - Reuses `ResultStore` refs and `recall`.
- **Domain-neutrality.** Selection is by value shape and JSON structure, never by key names of one server.
- **Risks.**
  - Masking a result the model still needs (the recall ref mitigates).
  - Extraction noise on deeply nested Notion blocks.
  - Overlap with the run-ledger artifact projection (`kernel/ledger/artifact-projection.ts`). Check whether facts belong there before adding a new store (canonical-reuse rule).
- **Zero-token spike (S2).** Replay census over recorded traces with ≥8 turns (bonsai `01M8QY1A…` first).
  - For every tool call whose (name, normalized args) repeats an earlier call, or whose result overlaps an earlier result by >80%, record whether the earlier result was dropped or previewed at that point.
  - Check whether the value the model then used (in its next args or final answer) is in:
    - (i) the current head-120 digest;
    - (ii) the structural digest;
    - (iii) neither.
  - Also report the history share of the prompt per turn under N=2/3/5 masking.
  - Decision rule: build if (ii) retains the needed value in ≥80% of re-fetch cases where (i) failed.

### C3. Two-stage tool call: select from an index, then fill args under a grammar (local dialect)
- **Mechanism.** On local tiers, turns ship **no parameter schemas** for unused tools; schemas arrive only at fill time.
  - Stage 1: the model sees names + one-line descriptions (the existing index line format) and the used/required tools with full schemas. It either calls a full-schema tool normally, or names an index tool. Its output is constrained to `{tool: enum[names], intent: string}`, so the name is valid by construction (the Manus "mask, don't remove" idea, applied through grammar instead of logits).
  - Stage 2: a forced call that appends only that tool's schema (compact, `$defs` inlined) and decodes args with Ollama `format` = the tool's `inputSchema`.
  - Stage 2 shares the stage-1 prefix, so KV reuse makes its prefill cost about the schema plus one line.
  - After use, the tool joins the full-schema set (current behaviour).
- **Saving.** Turn schema cost falls to about index (34 lines ≈ 0.85K) plus used tools. That is **~6-7K tokens/turn**, at the price of one extra short generation per first use of a tool.
- **Accuracy evidence.**
  - Selection from a small list: "Less is More", repo E2.
  - Argument validity: grammar-constrained decoding guarantees schema-valid JSON. This is a property of the mechanism, not an empirical claim; semantic correctness is not guaranteed.
  - Missing argument prose on the local profile is already the status quo (compact profile strips descriptions) [R].
  - No published study of this exact two-stage design on 7-30B models was found. **This is the most speculative of the top three.**
- **Fit.**
  - Reuses the forced-call `format` path in `llm-provider/src/providers/local.ts` and the index line renderer (`tool-index-disclosure.ts`).
  - Stage orchestration belongs in the act/think boundary (kernel-warden). The provider needs no new API beyond what the forced call uses.
  - Dialect-gated: Ollama/llama.cpp first; native-FC cloud providers keep their tools array (Anthropic and OpenAI have server-side tool search).
- **Domain-neutrality.** Works from any `inputSchema`. Coverage is bounded by the schema-to-grammar converter (`$ref`, `anyOf`, `pattern`).
- **Risks.**
  - Grammar gaps on complex MCP schemas.
  - Higher latency per new tool.
  - Thinking models under `format` (the repo already turns thinking off for forced calls [R]).
  - Two model calls per action complicate the trace and step accounting.
  - Must be pinned against the 2026-08-19 "prose-only tool is uncallable" failure. Stage 1's enum makes the tool callable, which is the opposite case, but it still needs a test.
- **Zero-token spike (S3).**
  - (a) Grammar coverage: run every cached MCP `inputSchema` (77 Notion + any other cached servers) through llama.cpp's `json_schema_to_grammar` offline, or through Ollama with `num_predict: 1` (local compute only). Count failures and unsupported keywords.
  - (b) Stage-1 prompt size per turn for the bonsai trace's turn sequence, counted with Ollama `prompt_eval_count`, as in the 12-01 method.
  - (c) KV-reuse check: `prompt_eval_duration` of stage 2 with a shared prefix versus a cold call.
  - Decision rule: build if ≥95% of schemas compile, stage-1 prompt ≤35% of the current one, and stage-2 warm prefill ≤20% of cold.

### C4. Compact signature rendering of schemas (TS/TSCG-style) for text-parse and local tiers
- **Mechanism.** Render each tool as a one-line typed signature, e.g. `notion-create-pages(pages: {properties: Record<string,string|number>; content?: string; ...}[], parent?: {page_id: string}|{data_source_id: string})`, instead of JSON Schema. Applies where the harness controls the prompt text (text-parse dialect, the index, code-action).
- **Saving.** TSCG reports 52-57%; TOON 23% for schemas. On 8.2K: **~2-4.5K tokens/turn**. JSON quoting and `"type":` boilerplate are most of the ~18K "structure" chars measured in the 12-01 doc [R].
- **Accuracy evidence.** Weak: TSCG is single-author and unreplicated; there is no controlled TS-versus-JSON study; Cloudflare's "models know TS" argument is rationale, not data. Risk: native FC on Ollama uses each model's chat template, usually JSON in `<tools>`, which is what the model was tuned on, so moving off it may cost accuracy.
- **Fit.** Extend `code-action/tool-binding.ts` to render nested shapes, which fixes the `unknown[]` gap [R], and reuse that renderer for the index lines and the text-parse dialect. One renderer, three consumers.
- **Domain-neutrality.** Full.
- **Risks.** Off-distribution for native FC; `anyOf`/`pattern` rendering is lossy.
- **Zero-token spike.** Render the 34 schemas in TS form and count tokens with the bonsai and qwen tokenizers via Ollama `prompt_eval_count`, against the compact JSON. Also diff the information content: every required field, enum and nested property must survive.

### C5. Lean JSON result projection (structure-aware result compression)
- **Mechanism.** Before the preview/budget step, transform JSON results deterministically:
  - drop `null`, empty arrays and objects, and values equal to a sibling default;
  - collapse homogeneous arrays of objects into a header + rows table (TOON-like);
  - replace long opaque strings (base64, signed URLs over N chars) with refs;
  - dedupe repeated subtrees.
- **Saving.** TOON reports up to 32% on tool results. For Notion `fetch`/`search` results, which are rich-text-heavy, I'd guess 30-60%. Applies to every result, so it compounds with C2.
- **Accuracy evidence.** LongFuncEval: shorter responses help open models a lot. The format-change risk is low for reading (unlike tool *calls*).
- **Fit.** A pre-pass in `compressToolResult` (`attend/tool-formatting.ts:483`), or at the MCP result boundary in `packages/tools/src/mcp/`. Full content stays in `ResultStore`.
- **Domain-neutrality.** Full.
- **Risks.**
  - Table rendering may confuse models that expect JSON.
  - Lossy if the "default" inference is wrong; keep it to null/empty only at first.
- **Zero-token spike.** Run the transform over every recorded MCP tool result in local traces and Cortex DB copies. Report chars before and after, and assert that every scalar leaf (ids, numbers) is still reachable.

### C6. Error-taught nested shapes (depth-capped wire, full shape on first failure or use)
- **Mechanism.** For **unused** tools on local tiers, cap the wire schema at depth 1-2. A nested object shows as `object` with its property names only. The input validator's error returns the exact sub-schema needed, in compact rendering. After first use the full schema ships (current behaviour).
- **Saving.** The 12-01 doc measured another ~1.2K (depth 3) to ~1.4K (depth 2) qwen tokens [R]; depth 1 is perhaps 2-3K [I].
- **Accuracy evidence.** Anthropic "errors should teach"; SWE-agent's lint-guardrail ablation (repo E3). Against it: the 12-01 doc explicitly warns that a depth cap reintroduces the "schema says less than the server requires" defect. Its cost is one failed call per nested-tool first use.
- **Fit.** `wire-parameter-schema.ts` plus `packages/tools/src/validation/input-validator.ts` (currently being edited on this branch). Small.
- **Risks.** Extra turns; small models may not repair from error text.
- **Zero-token spike.** Schema-utilization census (see S0 below): if the deep tools (create-pages, create-comment, update-page, update-data-source) are rarely called, most of their cost is waste and the cap is nearly free.

### C7. Code-mode meta-tool inside the kernel (programmatic tool calling for MCP)
- **Mechanism.** Add one `run-code` meta-tool to the ReAct kernel. It reuses the code-action sandbox, exposes MCP servers as typed namespaces (`notion.search({...})`), and returns only `console.log` output. A `search-api(code)` companion queries the tool catalog object, as Cloudflare does. Per-server `.d.ts` is read on demand.
- **Saving.** Surface ~1-2K tokens; intermediate results never enter context (Anthropic: -37% tokens on research tasks; up to 98.7% on a pass-through workflow).
- **Accuracy evidence.** Frontier only (+3-5pp, Anthropic). There is no published small-model evidence, and Cloudflare published no metrics. Small models write buggier code; the repo's own code-action history shows bridge defects (identifier sanitizing, approval scope).
- **Fit.** High reuse (sandbox, bindings, approval scope), but it needs the nested-type fix (C4), ledger/approval parity with the kernel act path, and a guardrail review. Effort is the highest of the list.
- **Domain-neutrality.** Full.
- **Risks.** Security surface; small-model code reliability; a second execution path next to `executeToolAndObserve` (the one-execution-boundary rule [R: MEMORY, `one-execution-boundary.test.ts`]).
- **Zero-token spike.** A trace census of pass-through results: how often a tool result's content (ids, values) shows up only as the next call's args and never in the answer. That fraction bounds the result-side saving.

### C8. Namespace (server-level) hierarchical disclosure
- **Mechanism.** Turn 0 lists one line per MCP server with a computed capability summary (verbs × nouns from tool names). `discover-tools` gets a `server` argument; the ranker (C1) works within a namespace. This is the OpenAI namespace guidance and the MCP-Zero two-stage idea.
- **Saving.** On top of the index: 34 lines → 1, ~0.8K tokens. Small once C1 or C3 exist.
- **Accuracy evidence.** Mixed. MCP-Zero claims accuracy at 3K tools, but with large models. The repo's family-disclosure rejection and the "small models don't call discovery" history argue against adding a mandatory hop.
- **Fit.** `tool-index-disclosure.ts`, `discover-tools.ts`.
- **Risks.** An extra round trip on small models.
- **Zero-token spike.** Count servers and tools per server in Cortex catalogs. Only useful above ~100 tools; low priority for the 40-tool case.

### C9. Tokenizer-calibrated budgets (enabler)
- **Mechanism.** Calibrate chars-per-token per model from observed `tokensIn` against assembled chars (already recorded per turn in traces), and store it in the existing calibration path (`packages/llm-provider/src/calibration.ts`). Every budget (schema, recency, compaction) then bills real tokens.
- **Saving.** None directly. It corrects the ~25-30% underbilling on bonsai [R: 12-01 doc], which today makes "25% of window" really ~31-33%.
- **Fit / effort.** Tiny. **Risk.** Low.
- **Zero-token spike.** Compute the ratio across existing traces per model.

### Considered, not recommended now
- **Prefix-cache-stable prompts as a lever on their own:** already ablated (stableToolList, opt-in, no lift) [R]. Fold the principle into C1 and C3 (intent-gated re-ranking, append-only), but do not build a separate mechanism. If C3 is built, measure KV reuse there.
- **LLM summarization of history:** JetBrains shows it buys nothing over masking at extra cost, and it conflicts with "deterministic over LLM-driven".
- **MCP gateway as a product:** relocates the problem; the framework already has allowlists.

---

## 3. Ranking (impact per effort)

| Rank | Candidate | Est. saving (40-tool case) | Accuracy evidence | Effort | Why this rank |
|---|---|---|---|---|---|
| 1 | **C1 relevance-ranked budget + hybrid retrieval** | ~5.5-6.5K tok/turn | Medium-strong (RAG-MCP, tool search, Less-is-More); risk documented (ToolRet) | M | Largest saving with the most external evidence. It fixes a real gap (catalog-order fill) and degrades gracefully (misses still resolve by name). |
| 2 | **C2 structural digest + rolling masking** | 1-3K tok/turn plus avoided re-fetch turns (~10K+ each) | Medium (JetBrains, LongFuncEval); local-model evidence n=1 | S-M | Targets the failure actually observed (re-fetch loops). Deterministic, mostly inside existing modules. |
| 3 | **C3 two-stage select-then-fill under grammar** | ~6-7K tok/turn | Weak-medium; mechanism-level guarantees, no published small-model study | M-L | Most innovative and the biggest per-turn cut on local; reuses the forced-call `format` path. Spike first: it may die on grammar coverage. |
| 4 | C5 lean JSON results | 30-60% of result tokens (guess) | Medium (TOON, LongFuncEval) | S | Cheap, compounds with C2; could ship before C2. |
| 5 | C9 token calibration | 0 direct; fixes ~25-30% budget error | n/a (correctness) | XS | Do it regardless. |
| 6 | C4 TS/compact signatures | ~2-4.5K tok/turn | Weak (single preprint) | M | Fix the code-action `unknown[]` gap regardless; wider use waits on evidence. |
| 7 | C6 error-taught nested shapes | ~1-3K | Mixed; prior doc warns against it | S | Decide from the utilization census. |
| 8 | C7 kernel code-mode | large on pass-through flows | Frontier-only | L | High risk on small models; revisit after C4. |
| 9 | C8 namespaces | ~0.8K | Mixed / repo-negative | S | Only matters above ~100 tools. |

**S0, a shared prerequisite spike (cheapest, run first).** A schema-utilization census over all recorded runs with ≥10 tools: per run, the share of shipped schema tokens that belongs to tools actually called. This one number sizes C1, C3 and C6 together. If 80-90% of schema tokens are never used (my expectation for the bonsai run), every disclosure candidate is worth building. Zero tokens, read-only over traces.

## 4. Recommendation: top 3 spikes
1. **S1 (C1):** offline retrieval eval. Keyword vs BM25 vs embedding vs fused (+ synthetic queries) on gold (task → tools called) pairs from traces plus hand intents over the 77 cached Notion tools and one other server. Metrics: recall@5 and @8, and schema chars at k. Gate: fused recall@8 ≥ 0.9 and ≥ +15pp over keyword.
2. **S2 (C2):** replay census of re-fetches. For each repeated call, was the needed value lost, kept by the head-120 digest, or kept by a structural digest? Plus history share per turn under N=2/3/5 masking. Gate: the structural digest rescues ≥80% of the cases the current digest loses.
3. **S3 (C3):** grammar coverage of all cached MCP schemas, stage-1 prompt size (Ollama `prompt_eval_count`), and stage-2 warm-vs-cold prefill (`prompt_eval_duration`). Gate: ≥95% compile, stage-1 ≤35% of current, warm stage-2 ≤20% of cold.

Any candidate that passes its spike then goes through the ablation gate (≥2 tiers) before becoming a default: each one changes default assembly.

## 5. Honesty notes
- Every saving above is an estimate from the 12-01 measurements plus arithmetic; none is measured.
- The cause of the bonsai loop (schemas versus compaction) is still INCONCLUSIVE per the 12-01 doc. C2's value rests on that one trace.
- Vendor numbers (Anthropic, Cloudflare) come from vendor evals on frontier models. Most of the published small-model evidence uses 8B fine-tunes or Phi-4, not 27B general models at 32K.
- TSCG and "When Tools Look Alike" are preprints or listings. I did not read the TSCG body (the PDF was not parseable); its numbers come from the abstract.
