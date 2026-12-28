---
"@reactive-agents/reasoning": patch
"@reactive-agents/reactive-intelligence": patch
"@reactive-agents/runtime": patch
"@reactive-agents/cortex": patch
---

HIL Round 2 & R2b: KV-cache prefix stability, default coarse-epoch observation masking, Turn-0 prompt slimming, and tool-gate/answer-turn harness fixes:

- **Preserve read-only evidence in required-first tool gating (`@reactive-agents/reasoning`)**: Allow already-satisfied required tools, relevant tools, and local read-only evidence tools (`file-read`, `recall`, `find`) to run alongside missing required tool calls in the same parallel batch instead of refusing them (`harness:evidence-withheld`).
- **KV-cache prefix stability & coarse-epoch observation masking (`@reactive-agents/reasoning`, `@reactive-agents/runtime`)**: Remove retroactive `isLatest` / `keepWithinHeadroom` in-place rewriting of historical tool results (projecting once at append time with a constant turn-independent window-scaled budget and emitting `guard:kv_prefix_stability:pass@append-once-tool-result-budget`), enable `observationMasking` by default with `cadence: "batched"`, `batchStride: 6`, `keepRecentToolResults: 4`, `minCharsToMask: 400`, and capability-aware `minPromptTokensToMask` (`0` local / `12,000` when `supportsPromptCaching` is true), ship `recall` stably from Turn 0 whenever compression/scratchpad is active, and suppress no-op `[answer]` `volatileTail` emission and Turn-0 `msg[0]` mutation.
- **Withheld answer-turn & broken-tool-exit fixes (`@reactive-agents/reasoning`)**: Disable the `provedNative` bypass when `toolsWithheld === true` so `<tool_call>` text emitted on a tools-withheld answer turn parses and triggers the refusal/re-ask path, and guard `broken-tool-exit` to `state.status === "thinking"` so queued native tool calls (`state.status === "acting"`) are never dropped.
- **Turn-0 prompt slimming & truthfulness (`@reactive-agents/reasoning`, `@reactive-agents/reactive-intelligence`, `@reactive-agents/cortex`)**: Compact `<available_skills>` entries to 1-line terse Markdown bullets, soften `Shell-first` and `activate-skill` wording, omit duplicate plain-name `MCP servers:` lines when Pre-Act Orientation emits the enriched directory, and strip `CORTEX_SYSTEM_LINE` / `CORTEX_READ_ONLY_SYSTEM_LINE` when `cortex` is not callable on the Turn-0 tool surface.
