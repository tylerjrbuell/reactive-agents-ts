---
"@reactive-agents/core": patch
"@reactive-agents/llm-provider": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/trace": patch
"@reactive-agents/tools": patch
"@reactive-agents/cortex": patch
---

Path C QA Round 15 root-cause fixes:

- **Cortex trace & receipt lookup + Inspector empty-state copy**: Honor `CORTEX_TRACE_DIR`, `REACTIVE_AGENTS_TRACE_DIR`, and `REACTIVE_AGENTS_HOME/traces` (plus isolated `dataDir`) across `GET /api/chat/sessions/:sessionId/turns/:turnId/trace` and `GET /api/runs/:runId/receipt`, fall back to trace-backed runs on `/api/runs/:runId/receipt` to avoid false 404s, and distinguish recent unavailable traces (`"Trace indexing or unavailable for this turn."`) from older cleaned-up traces in `ChatTraceDrawer`.
- **Ollama `llm-exchange` `response.usage` token telemetry**: Harden Ollama streaming/non-streaming token count parsing and multi-chunk accumulation (`prompt_eval_count` / `eval_count`), emit structured `response.usage` (`inputTokens`, `outputTokens`, `totalTokens`) on `LLMExchangeEmitted`, and preserve/normalize `response.usage` in `@reactive-agents/trace`.
- **Cross-session approval toast, plain workspace-access refusal copy, and structured session validation**: Dismiss other-session `Approval needed` toasts when navigating between chat sessions (preserving pending approvals in Session A and Inbox), replace raw `.withTools({ additionalRoots: [...] })` SDK syntax in `packages/tools` path-policy refusals with plain surface-neutral workspace-access guidance, and return structured HTTP 400 validation errors naming unsupported/invalid fields on `POST /api/chat/sessions`.
