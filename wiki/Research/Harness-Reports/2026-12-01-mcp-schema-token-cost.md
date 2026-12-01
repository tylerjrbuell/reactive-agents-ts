---
type: research
status: complete
created: 2026-12-01
tags: [harness-report, tools, mcp, token-cost, notion, cortex]
---

# MCP tool-schema token cost before and after f79093628 (Notion, Cortex)

**Question.** bonsai-2:27b looped in Cortex (trace `01M8QY1A1FV32WYG3PXK4KHGF1`). Its first turn had a much larger prompt than a qwen3:4b run an hour earlier (`01M8QTCZ80WW9NVSETNA2QCXP3`). How much of that growth comes from commit `f79093628`, which sends MCP tools' full parameter schemas, and how much from the larger tool count?

**Answer.** On the 34 Notion tools bonsai saw, the schema change accounts for about 8.2k of the 12.8k prompt tokens on turn 1 (64%). Per tool, the cost grew 3.3x (bonsai tokenizer: 105 to 345 tokens per Notion tool). Tool count alone, with the old schemas, would have put turn 1 near 4.6k tokens. The main cause is that the verbatim path bypasses the compact-profile rule: on the `local` tier the harness drops parameter descriptions, but only at the top level. Nested descriptions now ship in full. Applying that existing rule at every depth recovers about 45% of the growth and keeps the array-of-object shape fix.

## Method (read-only)

- **Schemas.** 77 real Notion `inputSchema`s from Cortex's cached catalog (`cortex_mcp_cached_tools`, server `notion`). They were read from a copy of `apps/cortex/.cortex/cortex.db`; the live DB was not opened.
- **Tool sets.** Taken from each trace's first `llm-exchange.toolSchemaNames`. bonsai: 40 tools, of which 34 are Notion. qwen: 13 tools, of which 7 are Notion. The other 6 tools (`web-search`, `crypto-price`, `todo`, `activate-skill`, `request_user_input`, `recall`) did not change and are excluded from the per-tool numbers.
- **Tier.** Both runs resolved tier `local`. That gives `toolSchemaDetail: "names-and-types"`, so `compactProfile` is true in `think.ts`: the tool description is `""` and each parameter's top-level `description` is dropped (`buildWireParameterSchema`).
- **Before.** The registration inline in `tool-service.ts` at `f79093628^` (name, folded type, description, required), then `toParameterJsonSchema` from `f79093628^`.
- **After.** `mcpInputSchemaToParameters`, then the current `toParameterJsonSchema`.
- **Wire path.** Both variants then go through the kernel `toWireTool` path and `normalizeToolSchema`, as `toOllamaTools` does.
- **Token counts.** Real counts come from Ollama `prompt_eval_count` for a call with the tools minus a call without them (`num_predict: 1`, nonce system message so no prefix cache). The repo estimator (chars/4) is shown next to them.
- **Scripts** (scratchpad, not committed): `measure.ts`, `ollama-count.ts`.

## Trace ground truth (turn 1, `response.tokensIn`)

| Run | Model | Tools | tokensIn | Schemas |
|---|---|---|---|---|
| `01M8QTCZ80WW9NVSETNA2QCXP3` (22:29) | qwen3:4b | 13 | 1,521 | pre-commit (flattened) |
| `01M8QY1A1FV32WYG3PXK4KHGF1` (23:33) | bonsai-2:27b | 40 | 12,805 (12.8k–14.8k over 15 turns) | verbatim |

The brief's figures (~17k and ~2.4k) do not match the traces. The traces record 12,805 and 1,521 on turn 1. The two tokenizers also differ: the same text costs about 1.25–1.4x more tokens on bonsai.

## Real token cost of the Notion tool arrays (compact profile)

| Notion set | Tokenizer | Before | After (verbatim) | No nested desc | No nested desc + depth 3 | No nested desc + depth 2 |
|---|---|---|---|---|---|---|
| bonsai's 34 | bonsai-2:27b | **3,557** (105/tool) | **11,732** (345/tool) | 8,250 (243/tool) | n/m | n/m |
| bonsai's 34 | qwen3:4b | 2,548 (75/tool) | 9,486 (279/tool) | 6,257 (184/tool) | 5,076 (149/tool) | 4,896 (144/tool) |
| qwen's 7 | qwen3:4b | 668 (95/tool) | 3,706 (529/tool) | 1,672 (239/tool) | 1,554 | 1,519 |

n/m = not measured (Ollama restarted mid-run once; bonsai was re-run for three variants only). chars/4 matches qwen3:4b within 10% (about 4.0–4.6 chars/token). bonsai runs about 3.0–3.3 chars/token.

### Decomposition of bonsai turn 1 (bonsai tokenizer)

- The 34 Notion tools as shipped cost 11,732 tokens. The rest of the prompt (system prompt, 6 other tools, chat template, user message) is therefore 12,805 − 11,732 ≈ **1,073**.
- The same turn with the pre-commit schemas: 1,073 + 3,557 ≈ **4,630** tokens (≈116/tool across 40 tools).
- The share from the schema change: 11,732 − 3,557 = **8,175 tokens (64% of turn 1)**. The larger tool count (40 vs 13) explains the rest: about 4.6k against qwen's 1.5k, measured with two different tokenizers.
- Per tool, the jump from ~145 to ~420 that the brief reports (trace: 117 to 320) comes almost entirely from the schema change. Before the commit, bonsai's turn would have cost about 116 tokens per tool, the same as qwen's run.

### Implied per-turn prompt at 40 tools (bonsai tokenizer)

| Projection | Turn-1 prompt (est.) | Change over the run's 15 turns |
|---|---|---|
| Before f79093628 | ~4.6k | ~123k fewer tokens than shipped |
| Verbatim (shipped) | 12.8k (measured) | — |
| Compact rule at every depth | ~9.3k | ~52k fewer than shipped |

## Per-tool wire size (chars, bonsai's 34, sorted by verbatim compact size)

Depth = deepest nesting below a parameter (each `properties`/`items`/`anyOf` level counts 1). The "full" columns show the same tool on a `toolSchemaDetail: "full"` profile (mid tier and above, which keep the tool and parameter descriptions).

| Tool | Depth | Before | Verbatim | No nested desc | + depth 3 | Full, before | Full, verbatim |
|---|---|---|---|---|---|---|---|
| notion-create-pages | 8 | 393 | 8204 | 2377 | 2080 | 4907 | 12718 |
| notion-create-comment | 8 | 453 | 6544 | 4051 | 854 | 4539 | 10630 |
| notion-update-page | 6 | 786 | 4169 | 2174 | 1953 | 9715 | 13098 |
| notion-search | 2 | 508 | 3752 | 2300 | 2300 | 4084 | 7328 |
| notion-update-data-source | 5 | 467 | 3309 | 2108 | 1521 | 4674 | 7516 |
| notion-create-meeting-note | 2 | 350 | 1653 | 1229 | 1229 | 1958 | 3261 |
| notion-move-pages | 2 | 381 | 1557 | 1045 | 1045 | 1641 | 2817 |
| notion-create-folder | 2 | 282 | 638 | 506 | 506 | 1058 | 1414 |
| notion-create-database | 1 | 377 | 634 | 534 | 534 | 4799 | 5056 |
| notion-get-version-changes | 1 | 416 | 616 | 534 | 534 | 2484 | 2684 |
| notion-list-page-backlinks | 1 | 364 | 574 | 480 | 480 | 1293 | 1503 |
| notion-create-view | 0 | 467 | 564 | 564 | 564 | 4899 | 4996 |
| notion-update-folder | 1 | 434 | 542 | 542 | 542 | 1643 | 1751 |
| notion-create-suggested-edit | 0 | 425 | 475 | 475 | 475 | 1682 | 1732 |
| notion-get-users | 0 | 326 | 427 | 427 | 427 | 1571 | 1672 |
| notion-fetch | 0 | 352 | 352 | 352 | 352 | 4103 | 4103 |
| notion-delete-databases | 1 | 324 | 351 | 351 | 351 | 1632 | 1659 |
| notion-get-comments | 0 | 348 | 348 | 348 | 348 | 3035 | 3035 |
| notion-delete-pages | 1 | 312 | 339 | 339 | 339 | 1496 | 1523 |
| notion-create-file-upload | 0 | 290 | 334 | 334 | 334 | 1791 | 1835 |
| notion-memory-search | 0 | 272 | 328 | 328 | 328 | 1123 | 1179 |
| notion-update-view | 0 | 303 | 303 | 303 | 303 | 3296 | 3296 |
| notion-update-comment | 0 | 297 | 297 | 297 | 297 | 1237 | 1237 |
| notion-get-suggested-edit | 0 | 277 | 277 | 277 | 277 | 928 | 928 |
| notion-list-favorite-pages | 0 | 272 | 272 | 272 | 272 | 838 | 838 |
| notion-list-private-pages | 0 | 271 | 271 | 271 | 271 | 955 | 955 |
| notion-download-attachment | 0 | 270 | 270 | 270 | 270 | 1446 | 1446 |
| notion-list-shared-pages | 0 | 270 | 270 | 270 | 270 | 947 | 947 |
| notion-list-recent-pages | 0 | 270 | 270 | 270 | 270 | 1047 | 1047 |
| notion-delete-comment | 0 | 257 | 257 | 257 | 257 | 941 | 941 |
| notion-duplicate-page | 0 | 251 | 251 | 251 | 251 | 1004 | 1004 |
| notion-download-skill | 0 | 241 | 241 | 241 | 241 | 787 | 787 |
| notion-get-enabled-skills | 0 | 218 | 218 | 218 | 218 | 759 | 759 |
| notion-get-self | 0 | 208 | 208 | 208 | 208 | 679 | 679 |
| **Total** | | **11,732** | **39,115** | **24,803** | **20,501** | **78,991** | **106,374** |

Seven tools (create-pages, create-comment, update-page, search, update-data-source, create-meeting-note, move-pages) carry 29.2k of the 39.1k verbatim chars. 18 of the 34 tools changed by less than 10%.

All 77 cached Notion tools, compact: 25.1k chars before, 82.7k verbatim, 52.9k with no nested descriptions.

## What dominates (verbatim, compact, bonsai's 34)

Chars removed when one keyword class is dropped below the top level:

| Keyword | Chars | Share of 39.1k |
|---|---|---|
| nested `description` | 14,312 | 37% |
| `additionalProperties` | 2,787 | 7% |
| `enum` | 1,703 | 4% |
| `pattern` | 1,356 | 3% |
| `format`, `minLength`, `maxLength` | 275 | <1% |
| `examples`, `default`, `title`, `const` | 0 | 0 |

The rest (~18k) is structure: `type`, `properties`, `required`, `anyOf` branches (create-pages `position` 1.9k, `parent` 1.3k; search `filters` 3.2k; create-comment `rich_text` 6.1k).

Nested descriptions are prose, and some of it constrains values. For example, the `pages[].properties` description gives the date-split and `__YES__`/`__NO__` checkbox rules. The compact profile was never meant to show that prose (W2d 2.4, `think.ts` `toWireTool` comment). Before the commit, the local tier never saw it.

## Shape fix survives every capped variant

`notion-create-pages.pages.items` stays `type: "object"` with its 8 property names (`properties`, `content`, `template_id`, `icon`, `cover`, `full_width`, `is_skill`, `preserve_internal_links`) in all variants, including depth 2. Before the commit it was `items: { type: "string" }`. The array-of-objects fix does not need nested descriptions.

## Second defect found: dangling `$ref`

The per-parameter verbatim copy drops the root `$defs`, so any `$ref: "#/$defs/..."` inside a parameter points at nothing on the wire.

- 4 of the 77 Notion tools declare root `$defs`: `notion-update-data-source` (in bonsai's set), `notion-query-data-sources` (14 refs), `notion-query-meeting-notes`, `notion-query-sessions`.
- Verified on the built wire: `notion-update-data-source` parameters carry `$ref`s but no `$defs`.
- The model sees an unresolvable reference.
- Unverified risk: providers that validate tool schemas (Gemini, OpenAI strict) may reject the request.

Pre-commit code did not have this problem, because it never sent nested structure.

## Recommendation (for tools-warden; reasoning-warden owns the projection site)

1. **Apply the compact-profile rule at every depth.** In `buildWireParameterSchema` (`packages/reasoning/src/kernel/capabilities/reason/wire-parameter-schema.ts:19-22`), when `compactProfile` is true, drop `description` recursively through `properties`/`items`/`anyOf`/`oneOf`/`allOf`/`additionalProperties`, not only at the top level. Keep `type`, `properties`, `required`, `items`, `enum`, `anyOf`.
   - This adds no new knob: it makes the existing local-tier contract hold for verbatim schemas.
   - Measured: bonsai 11,732 → 8,250 tokens (−3.5k per turn, 43% of the regression); qwen tokenizer 9,486 → 6,257.
   - Full-detail profiles (mid and up) stay verbatim. The Groq failure that motivated f79093628 was on a frontier tier, which keeps full fidelity.
2. **Carry root `$defs` with parameters that reference them.** Inline the referenced definitions, or attach `$defs` to the wire root. The second option keeps the converter pure and the schema valid. Pin it with `notion-update-data-source`.
3. **Do not add a depth cap now.**
   - Depth 3 saves another ~1.2k tokens (qwen tokenizer), and depth 2 another ~1.4k. Almost all of it comes from `create-comment.rich_text` (4,051 → 854) and `update-data-source`.
   - Those are the nested shapes a model must build correctly. Capping them brings back the defect class f79093628 fixed ("schema says less than the server requires").
   - Revisit only with evidence that a model still fails on prompt size after (1).
4. **Do not strip validation-only keywords.** `pattern`, `min*`/`max*`, `format`, `additionalProperties: false` add up to ~2.8k chars (~700 tokens). That is 11% of the remainder. They also tell the model its limits (`maxItems: 100`).

**What (1) does not fix.** The tool count (40 tools, 34 of them Notion) is still most of the remaining cost. Even before the commit, bonsai's turn would have been 3x qwen's. Disclosure for the `local` tier is `toolDisclosureMode: "index"`. Yet in the bonsai run 34 Notion tools reached the wire as `visible: allowed-floor`, because the Cortex allow-list puts every allowed tool on the floor. That is a separate question for the Cortex/runtime tool-surface owner, not part of this schema measurement.

## Caveats

- This report measures token cost only. It does not show that prompt size caused bonsai to loop: no A/B on the loop was run. The verdict on cause is **INCONCLUSIVE**.
- The bonsai token counts for depth-capped variants were not measured, because Ollama restarted once during the run. The qwen3:4b counts cover every variant.
- The schemas come from Cortex's cache at the time of the copy (2026-12-01 ~00:01). The live Notion server may have changed since.
