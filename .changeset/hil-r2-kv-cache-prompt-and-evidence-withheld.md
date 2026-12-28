---
"@reactive-agents/reasoning": patch
"@reactive-agents/reactive-intelligence": patch
"@reactive-agents/cortex": patch
---

HIL Round 2: KV-cache prefix stability, Turn-0 prompt slimming, and parallel tool-gate evidence preservation:

- **Preserve read-only evidence in required-first tool gating (`@reactive-agents/reasoning`)**: Allow already-satisfied required tools, relevant tools, and local read-only evidence tools (`file-read`, `recall`, `find`) to run alongside missing required tool calls in the same parallel batch instead of refusing them (`harness:evidence-withheld`).
- **KV-cache prefix stability (`@reactive-agents/reasoning`)**: Remove retroactive `isLatest` / `keepWithinHeadroom` in-place rewriting of historical tool results (projecting once at append time with a constant turn-independent window-scaled budget), ship `recall` stably from Turn 0 whenever compression/scratchpad is active (preserving call-time `not-ready` refusal for premature reads), and suppress no-op `[answer]` `volatileTail` emission and Turn-0 `msg[0]` mutation.
- **Turn-0 prompt slimming & truthfulness (`@reactive-agents/reasoning`, `@reactive-agents/reactive-intelligence`, `@reactive-agents/cortex`)**: Compact `<available_skills>` entries to 1-line terse Markdown bullets, soften `Shell-first` and `activate-skill` wording, omit duplicate plain-name `MCP servers:` lines when Pre-Act Orientation emits the enriched directory, and strip `CORTEX_SYSTEM_LINE` / `CORTEX_READ_ONLY_SYSTEM_LINE` when `cortex` is not callable on the Turn-0 tool surface.
