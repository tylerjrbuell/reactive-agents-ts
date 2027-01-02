---
"@reactive-agents/tools": patch
"@reactive-agents/llm-provider": patch
"@reactive-agents/memory": patch
"@reactive-agents/trace": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
"@reactive-agents/cortex": patch
---

Fix v0.24.1 Wave N-4 QA gate P0 blockers and P2-1 parity:
- **P0-1 (Read-only MCP classification & N/N policy-denied child settlement):** Unify fail-closed MCP annotation read-only classification (`isReadOnlyTool`, `toolEffect`, `isReadOnlyMCPTool`) while preserving F8(a) untrusted-MCP `ask` posture; stamp admitted read-only MCP proxies in `sub-agent-executor.ts` with `mutatesExternalState: false` and `requiresApproval: false`; add kernel ledger domain-tool outcome helpers and settle sub-agents whose attempted domain tool calls all failed or were policy-denied (`0` succeeded) as `failed` with truthful parent error propagation (preserving root-chat `policyRefused` UX).
- **P0-2 (Strict zero-inheritance child MCP scoping & fail-closed read-only Turn-0 filtering):** Treat empty `tools: []` identically to omitted `tools`, strip MCP names from inherited `focusedTools`, enforce defense-in-depth fail-closed `access: "read-only"` proxy filtering, and preserve `dynamicSubAgents.tools` (`access: "read-only"`, `allow`, `deny`) in Cortex Bot config/patch flows.
- **P0-3 (Memory extractor JSON grammar & trace-lint `loadMs` subtraction):** Add additive optional `responseFormat?: "json" | "text"` to `CompletionSeed` / `MemoryLLM`, forward `format: "json"` in Ollama `complete()`, tighten `MemoryExtractorTier2Live` (`responseFormat: "json"`, `thinking: false`, `maxTokens: 256`, terse JSON-only prompt), forward `responseFormat` and clamp `MEMORY_UTILITY_MAX_TOKENS = 256` in `bridgeMemoryLLM`, and update `lintUtilityThinkingRunaway` to evaluate decode duration (`decodeMs ?? durationMs - loadMs`) while strictly flagging utility `stopReason === "max_tokens"`.
- **P2-1 (`worker.spawn` unknown-parent parity):** Return the actionable `autonomic.list` hint from shared `fleet-ops.ts` `worker.spawn` so both HTTP `POST /api/ops/worker.spawn` and the `cortex` chat tool report the hint without duplication.
