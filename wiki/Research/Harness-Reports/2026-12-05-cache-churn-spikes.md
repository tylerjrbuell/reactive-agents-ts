---
type: research
status: complete
created: 2026-12-05
tags: [harness, prompt-cache, tool-surface, spike, zero-token]
---

# Cache churn spikes C2 and C3 (zero model tokens)

Source: 4421 trace files in `~/.reactive-agents/traces`; 192 carry `promptPrefixHash` (850 consecutive `llm-exchange` pairs, 163 with a changed `toolSurfaceHash`, 58 with a changed `promptPrefixHash`). Scripts: `/tmp/claude-1000/s/917561334226/scratchpad/c2c.mjs c2d.mjs c2e.mjs c3a.mjs c3b.mjs c3c.mjs c3d.mjs c3e.mjs`. The corpus is slightly larger than the earlier audit's (834 / 159).

## Decision rules (stated before measuring)

- C2 "coincides": over cloud pairs (gemini, openai) with the later call's `tokensIn >= 4096` (above every provider minimum cacheable size; a 2048 cut gives the same picture), mean and token-weighted cached share (`cacheReadTokensIn / tokensIn`) with the tool surface changed is at least 10pp below unchanged, n >= 15 changed pairs. A cache miss with 0 hit is a valid sample.
- C3 system prompt: name the varying fragment from recorded `systemPrompt` text; where the recording is truncated, say unverified and look for a correlated signal.
- C3 tool array: classify each changed pair by name-list diff into append, truncate-tail, reorder, insert/remove/swap mid, to/from empty.
- Append-only/pinned order "recovers cache" only if the append-class pairs show unchanged-level cached share.

## Instrument notes

- `tokensIn` includes cached tokens per provider, so the ratio is comparable. Gemini `promptTokenCount` includes `cachedContentTokenCount` (`packages/llm-provider/src/providers/gemini.ts:179`, `:205`). OpenAI `prompt_tokens` includes `prompt_tokens_details.cached_tokens` (`openai.ts:593`, `:961`). Anthropic `input_tokens` excludes cache pools but the adapter re-adds both (`anthropic.ts:76`, `totalInputTokens`). No Anthropic runs exist in this corpus.
- Instrument fault caught: `cacheReadTokensIn` is ABSENT (not 0) on Gemini calls with no cache hit. A first pass that required a numeric field dropped exactly the misses and showed only 0.43 vs 0.69. Absent is treated as 0 here. UNVERIFIED: that Gemini omits the field on a miss (consistent with the data: surface-changed calls are 23 of 29 absent) rather than the adapter dropping it; the adapters set it only when `typeof === number`.
- `toolSurfaceHash` hashes tool NAMES in order (`packages/reasoning/src/kernel/utils/prefix-hash.ts:39`). Body-only schema changes are not seen by it. `toolSchemas.hash` transitions were 174 vs 163 name transitions overall, so roughly a dozen body-only changes exist; not joined to cache here.
- `promptPrefixHash` hashes the full system string, but the recorded `systemPrompt` is cut at 4000 chars.

## C2: do cached-token drops coincide with tool-surface change?

Yes, strongly, on the small cloud sample. Cloud only (Ollama reports no cache fields: 0 of ~660 calls).

| Class (later call, tokensIn >= 4096) | n | mean cached share | token-weighted |
|---|---|---|---|
| surface unchanged | 221 | 0.612 | 0.711 |
| surface changed (any) | 27 | 0.099 (mean) | 0.077 |
| zero-hit calls | unchanged 25 of 221 | changed 20 of 26 | |

Per model: `gemini-flash-latest` unchanged 0.613 (n=101) vs changed 0.030 (n=18, 17 zero-hit). `gemini-2.5-flash` unchanged 0.743 (n=42) vs changed 0.416 (n=4). OpenAI (gpt-4o, n=11) never had a surface change; 0.776 share. The 2048 cut gives 0.516 vs 0.089 (n=265 vs 29).

By change shape (cloud, tokensIn >= 4096, token-weighted share):

| Shape | n | share |
|---|---|---|
| reorder (same set) | 4 | 0.308 |
| insert/remove/swap mid | 10 | 0.006 |
| append (new tools at the end) | 9 | 0.140 |
| truncate-tail | 3 | 0.000 |
| to/from empty | 1 | 0.000 |

Surface-changed pairs are 12.4% of cloud input tokens at >= 4096. Overall cloud cached share is 0.632; if the changed pairs cached like the unchanged ones it would be 0.711 (+7.9pp ceiling, and that ceiling assumes every change is avoidable).

Confounds and limits: n=27 changed pairs, 20 from one model (`gemini-flash-latest`); changes cluster at iterations 1 to 4 where a run is young; Gemini implicit caching is best effort, and `gemini-3.1-flash-lite` misses even when unchanged (43 of 84 zero-hit at >= 2048), so model matters. Association, not a controlled A/B (no pair with the surface forced stable). A pinned-surface A/B on one cloud model is the real test.

## C3a: what varies the system prompt mid-run

58 changed prompt hashes. 42 are at iteration 0 (different purpose calls interleaved: think to extract/synthesize/verify/plan; each purpose has its own system prompt, so these are not churn). Of 16 at iteration >= 1:

| Count | Cause | Evidence |
|---|---|---|
| 3 | Artifact: an `extract`-purpose call (no system prompt recorded) sits between two `think` calls; hash differs because purpose differs | `c3a.mjs`: `pa=extract`, `lenA` undefined |
| 7 | The `Goal:` line changes. Six swap a short goal for a `--- Conversation history ---` block plus current message (chat turn context folded into the goal); one drops the plan-posture prefix "Plan how to accomplish this; do not carry it out:" | recorded text diff; runs 01M911QS, 01M915AP/HS/NT, 01M916FX/RZ, 01M917AP |
| 6 | Unseen: the diff lies past the 4000-char cap (first differing index = 4000 in both runs). In both runs every change coincides with a tool-surface change at the same iteration (6 of 6; `c3c.mjs`), e.g. Notion tools swapped, `notion_notion-fetch` added | Fragment inferred, not seen: the tool index text appended to the system prompt (`reason/think.ts:~543`, `buildToolIndexText`). UNVERIFIED; fixing the recording cap would settle it |

Not a cause: `checklistSystemLine` returns a constant (`reflect/checklist-reminder.ts:77`), and guidance was already moved out of the system string into a trailing message (`think.ts` comment at ~560). In cloud pairs, the prompt hash changed together with the surface in only 1 of 34 changed pairs.

So the ~16 splits to about 13 real mid-run changes: goal/chat-history rewrite (7) and tool-index text following the tool surface (6, inferred), plus 3 recording artifacts.

## C3b: the tool-array changes (163 surface changes)

| Shape | Total | Ollama | Gemini |
|---|---|---|---|
| insert mid | 73 | 63 | 10 |
| remove mid | 18 | 16 | 2 |
| swap | 4 | 4 | 0 |
| reorder (same set) | 10 | 6 | 4 |
| append | 22 | 11 | 11 |
| truncate-tail | 6 | 3 | 3 |
| to empty (tools withheld) | 27 | 26 | 1 |
| from empty | 3 | 3 | 0 |

The audit's "95 mid-array" is insert 73 + remove 18 + swap 4. By cause (from name diffs):

- recall appearing: 22 (insert-mid, 18 at iteration 1, 4 at iteration 2). Position varies (index 0 to 4), i.e. it lands mid-array, not at the end.
- MCP tools (Notion, Umami, docs server) loaded or dropped as the allocator re-selects the callable set: about 45 of the mid changes (largest groups: +1 to +4 tools 24, +12 tools 3, -12 tools 5).
- capability tools (`web-search`, `crypto-price`) inserted at the FRONT ahead of meta tools `todo`, `activate-skill`, `discover-tools`: about 17. The first call carried only meta tools; the next call carries the capability set. The array is ordered capability tools first, then meta tools, so any capability growth is an insert, not an append.
- 10 pure reorders, no name change. UNVERIFIED cause (probably relevance or allocator order); not diagnosed.
- 27 to-empty: tools withheld on a call (exit or answer step); this removes the whole block, so any pinning scheme still loses cache there unless it uses `tool_choice`/mask rather than removal (OpenAI and Manus guidance, per the audit).

Not separated here: whether `discover-tools` explicit loads vs allocator re-selection caused each MCP change (`toolSchemaNames` does not record the trigger).

## Conclusion

1. C2: a tool-surface change coincides with a collapse of cached share on cloud (0.077 vs 0.711 token-weighted, n=27 vs 221). 12% of cloud input tokens sit on changed pairs. Ceiling if all were avoided: +7.9pp cloud cached share (0.632 to 0.711). Realistic recovery is lower.
2. Append-only tool ORDER is not expected to recover cache for cloud. The 9 cloud pairs where tools were purely appended cached 0.140, close to the mid-insert floor. Reason (inferred from provider prompt order, not tested): tools sit before the system prompt and messages in the rendered prompt, so any change to the tools block, appended or inserted, invalidates everything after it. Append helps only the part of the prefix before the change point. UNVERIFIED for Gemini's exact internal order.
3. What would recover cache: a stable tool SET and order across a run (the reorder-only 10, plus avoiding set changes), loading discovered tools into the message thread (end of conversation) instead of the tools array, and using tool choice or masking rather than removing tools on withheld calls. Reorder-only pairs cached 0.308 (n=4), so even same-set reorders hurt.
4. Size: at most 7.9pp of cloud cached share from the full set; a pin-order-only mechanism would address 4 of 27 changed cloud pairs (reorder) plus perhaps parts of the mid-insert class if the pinned order makes the inserted names land last, which still would not save messages after the tools block. Treat append-only as low expected value; a stable-set mechanism is the candidate, and it is adaptive, so it needs ablation (cloud tier, cached share, cost, plus no-harm on task success) before default-on.
5. Cheap pre-ablation fixes with no tool-order change: raise the 4000-char `systemPrompt` recording cap or record `toolIndexText` separately, and record the change trigger with `toolSchemaNames`, so the next spike can name causes instead of inferring.

Ollama: no cache fields exist, so Ollama KV-prefix reuse cannot be measured from these traces; its churn counts (63 of 73 insert-mid) show the same pattern but their cost is prefill time, a separate question.

## Decision (2026-12-05)

- C1 as append-only order: dropped. Pure appends cached 0.140 (n=9 cloud pairs) against 0.711 on an unchanged tool surface and 0.077 on a changed one. Order alone does not recover the cache.
- Loading discovered tool schemas through the message thread: rejected. Native function calling only accepts calls to tools declared in the tools array, so an undeclared schema cannot be called.
- Stable per-run tool set (with tool choice or masking instead of removal on withheld calls): deferred to 0.20.3+. It fights discovery, and its ceiling is +7.9pp of cloud cached share (0.632 to 0.711), from an association only (n=27 changed vs n=221 unchanged pairs), not a causal measurement.
- Order of work: instrument first, so a later A/B can attribute cost to a cause.

### Instrument fixes status

- (a) Gemini absent cache count: `cachedInputTokens` in `packages/trace/src/context-attribution.ts` now reads an absent `cacheReadTokensIn` as 0 for provider `gemini` when `tokensIn` is reported. Evidence: the Gemini caching guide reads `usage_metadata.cached_content_token_count or 0`, and the API reference types it as an optional integer. No page states "omitted on a miss" in those words, so the omission is inferred from that plus proto3 JSON omitting zero. Ollama stays undefined (never reports). Done, tested.
- (b) tool index recorded separately from the 4000-char `systemPrompt` cap: the producer is `packages/reasoning/src/kernel/utils/diagnostics.ts` (`truncate(args.systemPrompt, SYSTEM_PROMPT_MAX)` in the llm-exchange builder, about line 576), not trace. Needs the reasoning owner. Not done.
- (c) `toolSurfaceChange` trigger beside `toolSchemaNames`: the trigger is known only in the kernel where the tool surface resolves (`think.ts`, discover-tools, allocator, MCP load), not derivable in the reader. Needs the reasoning owner to emit it; then trace adds the optional field and reader. Not done: a trace field with no producer would be write-only.
- `buildToolIndexText` (`packages/reasoning/src/kernel/capabilities/reason/tool-index-disclosure.ts`, called at `think.ts:544`): YES, it changes the system prompt when the tool surface changes. `toolIndexText` is pushed into the system prompt parts whenever the allocator's `index` set is non-empty and no index stubs are used, so an allocator change rewrites the system string and invalidates the cache beyond the tools array.
