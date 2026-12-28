---
"@reactive-agents/llm-provider": patch
"@reactive-agents/runtime": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/reactive-intelligence": patch
---

HIL Round 4B (Catalyst Harness): frontier capability resolution, durable resume posture/origin persistence, guard precision, and recovery cleanup.

- **@reactive-agents/llm-provider**: Resolve Bedrock cross-region Anthropic aliases (`us|eu|ap|apac|global.anthropic.claude-*`) directly from `ANTHROPIC_STATIC_CAPABILITIES` (including `claude-opus-4-6`), infer Bedrock provisional tokenizers (`claude`/`llama`), add static/family capability rows for OpenAI `gpt-6*` models in `CHAT_TOOLS_REQUIRE_NO_REASONING` and `CHAT_TOOLS_REQUIRE_RESPONSES`, and classify HTTP `402` responses (e.g. Gemini prepayment credit depletion) as non-retryable billing/quota `LLMError` rather than rate limits.
- **@reactive-agents/runtime**: Persist nullable `toolPosture` and `origin` on durable `RunRecord` rows (with idempotent SQLite migration for existing databases) and forward both across `resumeRun`, `decideAndResumeRun`, `respondToInteraction`, and `fork` so resumed `run-started` trace events preserve exact posture and origin.
- **@reactive-agents/reasoning** & **@reactive-agents/reactive-intelligence**: Track distinct `activate-skill` loads as state-delta progress while keeping already-loaded duplicate reloads caught by loop detection; finalize empty `user-stop` runs cleanly as `partial` (`"Stopped by user."`) without abstention synthesis or failed `terminal_status_override`; and suppress contradictory `tool-failure-streak` recovery prose whenever kernel `recovery-steering` is active while keeping the structural `early-stop` backstop intact.
