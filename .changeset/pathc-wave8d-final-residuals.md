---
"@reactive-agents/cortex": patch
"@reactive-agents/runtime": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/trace": patch
---

Path C Wave 8d final Tier B residual fixes:
- `@reactive-agents/cortex`: apply short-horizon Turn-0 deferral to `read-only` posture (focusing minimal read core + read-only `shell-execute` while deferring `crypto-price`, `http-get`, `web-search`, `cortex`, and `load_mcp_server` behind `discover-tools`, and omitting `activate-skill` when no skills are configured) without weakening read-only security refusals.
- `@reactive-agents/runtime`: inherit parent `focusedTools` (intersected with `childAllowed`, skipped on explicit spawn tool overrides) into spawned child subagents so Turn-0 visible tool surfaces stay `<= 10` while keeping full `childAllowed` discoverable via `discover-tools`.
- `@reactive-agents/reasoning`: arm reactive GBNF `toolChoice: "required"` recovery in `isEmptyArgsRecoveryTurn` whenever any tool call in the preceding iteration's batch failed due to empty `{}` missing required parameters, including mixed batches alongside succeeding tool calls.
- `@reactive-agents/trace`: count distinct failing iteration values per `(runId, toolName)` in `lintEmptyArgsRepeat`, emitting `error` when empty-`{}` errors repeat across `>= 2` distinct iterations and `warn` when confined to a single iteration.
