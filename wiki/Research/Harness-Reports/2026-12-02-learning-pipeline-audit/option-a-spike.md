---
type: research
status: complete
created: 2026-12-02
tags: [harness-report, spike, recovery-hint, tool-arguments, json-schema, zero-token]
---

# Option A spike: path-addressed recovery hint

**Question.** When a tool call fails argument validation at a named error path, does the tool's subschema at that path, rendered in full, reject the failed value and accept the value that later succeeded? Bar from the [learning pipeline audit](../2026-12-02-learning-pipeline-audit.md), option A: build if the rate is at least 50% of the 131 argument-validation fail-then-succeed pairs.

**Answer.** Yes, narrowly: **68 of 131 (51.9%)**. Unevaluable cases count as misses. Over the 81 pairs where a tool schema was recorded, the rate is 68 of 81 (84.0%). Most of the hits are top-level missing-parameter cases. The nested cases, which motivated the change, were 9 of 9 evaluable hits, all Notion. The fix was built behind the existing recovery hint. It is pinned and red-on-cut, and it has not been ablated.

## Method (zero model tokens)

1. **Pairs.** The audit's pair rule, copied from `scan-fail-then-succeed.ts`, was run with argument values kept in memory. The corpus was the same: 4,291 traces under `~/.reactive-agents/traces/`, 1,574 JSONL files under `packages/benchmarks` and `wiki/Research/Harness-Reports`, and `apps/cortex/.cortex/cortex.db` opened read-only. It found the same **131** argument-validation pairs. The first failed call of each pair is the one evaluated, because the hint fires after it.
2. **Schema per pair.** The source was the tool body recorded in `llm-exchange.toolSchemas.bodies`. If the same run had one at or before the failure, that body was used (9 pairs). Otherwise the richest recorded body for the same tool from any run was used (72 pairs). As a last resort, `cortex_mcp_cached_tools.input_schema_json` was tried; it added none. **50 pairs had no schema anywhere**: 48 `umami/*` (its cached schemas are NULL and no trace records a body), 1 `session-control` and 1 `youtube_transcript/get_video_info`.
3. **Path.** The path was parsed from the error text: a quoted parameter (`Missing required parameter "query"`, `Parameter "type" must be ...`) or a clause path ending in a colon (`...: pages.0.properties.Name: Invalid input`).
4. **Resolve.** The path was walked through the JSON Schema: `anyOf`/`oneOf`/`allOf` (every branch that has the path), array `items`/`prefixItems` for numeric segments, `properties`, `patternProperties`, then `additionalProperties`.
5. **Discriminate** with `@cfworker/json-schema` (already in `node_modules`). The repo's own validator, `packages/tools/src/validation/input-validator.ts`, checks top-level parameters only, so it cannot validate a nested subschema. **Hit** = the subschema rejects the failed value AND accepts the successful value at the same location. When the success lacks the exact key (Notion `Name` became `title`), its sibling values at the same open-map or array location are used. A failed value that is absent counts as rejected only when the path is a required parameter (the missing-field case).

## Results

| Outcome | Pairs |
|---|---|
| **hit** (rejects failed, accepts success) | **68** |
| no schema recorded | 50 |
| accepts both (schema too loose to discriminate) | 12 |
| success has no value at that path | 1 |

| Path depth | Pairs | Hits | Note |
|---|---|---|---|
| 1 (top-level parameter) | 121 | 59 | 56 of the 59 are a missing required parameter; 10 hits are errors that already list the allowed values |
| 2 (`pages.0`, `filters.referrer`) | 4 | 3 | the miss is `umami/get_sessions`, which has no schema |
| 4 (`pages.0.properties.<key>`) | 6 | 6 | all Notion, the audit's motivating case |

**Misses explained.**
- The 12 "accepts both" are all `code-execute language`. The recorded body has `language: {type: string}` with no enum. The failures came from an older build whose `language` had an enum (`must be one of: javascript, typescript`). This is schema drift across the corpus, not a resolver defect; today's `code-execute` has no enum.
- The 1 "no value there" is `notion-search query_type`: the success dropped the field.

**Honest reading.** The bar passes on the brief's literal metric, but by 1.9 pp, and mostly on easy cases. For a missing top-level parameter, the "subschema" is the parameter's type, and the old hint already listed it whenever it was given the schema and was not truncated. The new content matters for nested paths. That is **9 of 131 pairs (6.9%)**, all `notion/notion-create-pages`, from 2 Gemini models. The one non-Notion nested pair has no schema. The corpus cannot show the mechanism generalizes past one tool family. Many recorded errors still carry the old schema-less text "Review the expected parameters above", because those runs predate the 2026-12-01 fix that passed the schema at the native-FC site.

**Production parity.** The shipped parser and resolver (`recovery-schema.ts`), run over the same 81 evaluable pairs, resolved a path in 81 of 81. All 68 spike hits resolve. 10 pairs produce a nested "At <path>" line.

## What was built

- `packages/reasoning/src/kernel/capabilities/attend/recovery-schema.ts` (new, 256 LOC): the recovery render moved out of `tool-formatting.ts` (921 to 871 LOC), plus:
  - `parseArgumentErrorPaths`: a generic path parser for dotted and bracketed indices. It never matches prose words, and a path counts only if it resolves in the schema.
  - `resolveErrorPaths`: unions, items, properties, pattern and open-map values.
  - The full-depth render, including `additionalProperties`. An empty `{}` value schema is not rendered.
  - `formatErrorPathSchemas`: nested paths only, at most 2, each at most 400 chars.
  - `formatToolParametersForRecovery(tool, keep)`: still capped at 600 chars. Parameters the error does not name are dropped first, as whole entries. No render is cut mid-word.
- `act/recovery-hint.ts`: on an argument-validation error with a schema, the hint is `At <path> the tool expects: <subschema>.` followed by the parameter list.
- `act/tool-execution.ts` (`executeToolCall`, the text path): the hint now gets the tool's schema, built from the `getTool` result it already fetched.
- No tool-specific or server-specific logic; nothing defaults on beyond hint content.

Sample hints rendered by production code from recorded schemas (schema text only, no argument values):

```
→ At pages.0.properties.title the tool expects: string | number | array of string | object {type: string (one of: file_upload), required; file_upload: object {id: string, required}, required} | null. Check argument format against notion/notion-create-pages parameters: pages (array of object {properties: object; content: string; ...}, required); creation_mode (string (one of: draft)); …. Fix the arguments to match and call notion/notion-create-pages again.
→ Check argument format against web-search parameters: query (string, required); maxResults (number). Fix the arguments to match and call web-search again.
→ Check argument format against crypto-price parameters: coins (array of string, required); currency (string). Fix the arguments to match and call crypto-price again.
```

**Hint size.** Top-level cases render as before, except that open maps now show their value type. Notion nested cases render 601 to 784 chars, against the old 600-char cap. That is about +25 to +50 tokens, and only on a failed call.

## Ablation plan (not run; ablation-warden runs it)

This change alters model-visible wording, so it needs the audit's A/B before anyone claims lift:

- **Arms.** This build against the parent commit. The H3 frozen suite, plus a bench session with a fixture tool whose schema has nested `additionalProperties` and enum paths (a Notion-shaped scripted MCP fixture).
- **Tiers.** k=5 on `qwen3:4b`, `cogito:8b` and one frontier model (gemini-3.1-flash-lite).
- **KEEP** if mean failed attempts per recovered pair drop by at least 25% on at least 2 tiers, accuracy does not regress by more than 3 pp, and token overhead is at most 2%. **Otherwise KILL** (revert the hint content; the module split may stay).
- Expect the effect only on nested-path fixtures. A suite without one cannot show lift: in the corpus, the top-level cases already got their parameter shape.

## Follow-ups

- **umami** schemas were never recorded (48 pairs; the cortex MCP cache holds NULL `input_schema_json`), so a fifth of the corpus cannot be checked. The owner is whoever owns the Cortex MCP cache.
- A nested description ("outside a database the only allowed property is `title`") is still not rendered. Adding it is a separate wording change and would need its own ablation.
