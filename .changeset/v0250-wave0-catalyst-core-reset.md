---
"@reactive-agents/reasoning": minor
"@reactive-agents/tools": minor
"@reactive-agents/runtime": minor
"@reactive-agents/trace": patch
"@reactive-agents/cortex": minor
---

Catalyst Core Reset (Cuts 1+2): replace heuristic disclosure, result rewriting, observation masking, and prose-heuristic verification with a flat, exact, deterministic kernel and Cortex surface.

- **Flat Turn-0 tool surface (`@reactive-agents/reasoning`):** Every permitted non-MCP tool is now visible from iteration 0 in both disclosure modes; only MCP tools are disclosed on demand. `discover-tools` appears only when a permitted tool is hidden, and `recall` appears only after a result or note is stored. Removed turn-0 Pre-Act orientation text, short-task tool deferral, and `PendingGuidance.preActOrientation`.
- **Exact tool results & byte-exact observation spills (`@reactive-agents/reasoning`, `@reactive-agents/tools`):** One context-window limit (1/4 of context window, capped at 32,000 chars) sizes tool results at arrival and in projection. Fitting results pass byte-exact and are never rewritten or masked mid-run; oversized results spill byte-exact UTF-8 (including minified JSON and integers `> 2^53`) under `.rax/runs/<runId>/obs/` and ship a 3-line notice naming only readers the agent actually has. Fixed false `tool_call_extracted [warn] unresolved` discards on finished Markdown answers mentioning MCP tool names.
- **Deterministic terminal verifier & honest all-tools-failed termination (`@reactive-agents/reasoning`):** Removed six heuristic prose verifier checks (`output-not-fabricated-listed-entities`, `spilled-observation-inspected`, `output-not-harness-parrot`, `output-not-shallow-giveup`, `output-not-continuation-intent`, `output-not-unbacked-action-claim`) and the `advisory-softfail` branch. Runs that executed at least one domain tool call with zero successes now settle `failed` in the shared finalize/verify path even when the model emits a final answer.
- **Child lazy MCP propagation (`@reactive-agents/reasoning`, `@reactive-agents/runtime`):** An absent `availableLazyServers` rail no longer hides `load_mcp_server`. Spawned sub-agents now inherit a monotonically narrowed `availableLazyServers` rail and `load_mcp_server` proxy (including servers the parent already hydrated, with zero MCP tools pre-registered on child iteration 0 unless named in `tools`).
- **Scoped Cortex plain-chat surface (`@reactive-agents/cortex`):** Plain `auto` and `answer-for-me` chats ship one flat Turn-0 surface under 3,000 tokens with `spawn-agents` and `manage-agents` directly callable and without the 60-op `cortex` management tool or its bundled `SKILL.md` (preserved for Bot Home/worker bindings, Forge, `/skill cortex` pins, explicit `tools: ["cortex"]`, and non-lean postures). `http-get`, `crypto-price`, `spawn-agent`, question cards, `recall`, and checklist are opt-in.
- **Trace attribution (`@reactive-agents/trace`):** `rax-diagnose` reads the v0.25 3-line oversize-result notice as an elided stand-in (`harness:evidence-truncated`) while preserving pre-v0.25 preview attribution.

### Breaking Changes

- **`@reactive-agents/reasoning`:** Removed `PendingGuidance.preActOrientation`, `observation-spillover` ledger entry kind, `observation_fidelity` guard event, result previews, LLM key-facts rewrite, observation masking, six heuristic prose verifier checks, and the `advisory-softfail` terminal branch. `observationMasking`, `observationSummary`, `previewItems`, and `toolResultPreviewItems` remain accepted as no-ops.
- **`@reactive-agents/tools`:** Removed `MAX_PRETTY_PRINT_SPILL_BYTES` and `formatSpillContent`; spilled observation files are always written byte-exact without JSON re-indentation.
- **`@reactive-agents/cortex`:** Plain `auto` and `answer-for-me` chats no longer attach `cortex`, `http-get`, `crypto-price`, `spawn-agent`, `request_user_input`, `recall`, or `checklist` by default (opt-in via Tools panel, `/skill cortex`, Plan mode, or explicit `tools`).
