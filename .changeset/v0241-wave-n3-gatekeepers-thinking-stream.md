---
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

Subtractive gatekeeper convergence & live incremental thinking streaming (Wave N-3):

- **Gatekeeper convergence (`@reactive-agents/reasoning`)**:
  - Speculative prose-heuristic `completion-gap` checks now emit `warn` (`cause: "substantive-tools-executed"`) instead of hard-redirecting substantive answers once real domain tools have succeeded (`successfulToolCalls > 0`), while keeping explicit deterministic contracts (`.withRequiredTools`, `minIterations`, `verifyCommand`, 0-ok/all-failed tool runs, empty content, `policyRefused`, and fabrication guards) strictly enforced.
  - `stall_deliverable` / `exit-gate` now promotes a substantive (>100 char) tool-backed model answer cleanly when no explicit deterministic contract failed, preventing multi-answer rejection loops, and conversational/research MCP tool spills on non-strict tasks downgrade to `warn` while local file/shell and strict quantitative/contract spills stay `reject`.
- **Live incremental `thinking_delta` streaming (`@reactive-agents/reasoning`, `@reactive-agents/runtime`)**:
  - Provider `thinking_delta` chunks now stream live as throttled, bounded `ThinkingEmitted` EventBus events (prompt first chunk so UIs clear `"Loading model"` immediately, 250ms/200-char throttle, capped at `THINKING_EMIT_MAX`, tail flush) with zero double-emission in `emitLLMExchange` and zero per-token JSONL trace noise.
- **Runtime config comments (`@reactive-agents/runtime`)**:
  - Cleaned up stale strategy-switching and `adaptive` comments in `agent-config.ts` and verified `configuration.md` has zero API-doc drift.
