---
"@reactive-agents/cortex": patch
---

Cortex follow-ups from the browser audit.

- A zero cost on a local provider (Ollama, LiteLLM) now reads "free (local)" everywhere a run's cost shows (run vitals, Runs table, compare, Costs page), matching the Models page, instead of `$0.00` or `price unknown`.
- A run held at a human gate (a tool approval or a `request_user_input` question, the framework's `RunPaused`) is stored as `awaiting-approval` or `awaiting-interaction`, not `live`. It no longer counts as running in the top bar or Runs, and the run header stops offering Pause and Stop for it. The resumed segment makes it live again; a restart without a pending turn closes it.
- The Models links on Settings meet a 24px tap target.
- `dev-stack` with `--isolated`, a non-default port or `--cwd` keeps run traces under its own data directory (`CORTEX_TRACE_DIR` and `REACTIVE_AGENTS_TRACE_DIR`), so test stacks no longer write into `~/.reactive-agents/traces`.
- Saving a prompt from a chat keeps a loop's lifetime and per-fire cost cap, and a goal's regex and must-include criteria in full, not only rubric criteria.
