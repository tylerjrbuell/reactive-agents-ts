---
"@reactive-agents/core": minor
"@reactive-agents/runtime": minor
"@reactive-agents/cortex": minor
"@reactive-agents/ui-core": patch
"@reactive-agents/svelte": patch
---

Cortex Workbench One Log durable history, Check receipts, and Inspector polish:

- **One Log durable history:** append-only `session_entries` with derived `session_heads`, atomic dual-write backfill and cutover, rewind markers, and retirement of legacy `cortex_chat_turns` dual writes.
- **Truthful receipts & live Inspector:** 3-state Check receipts, truthful live phase pills, meta-tool receipt chips, default turn selection in the Chat Inspector, trace skills telemetry, Ollama usage telemetry, and non-stream chat trace flush.
- **Approvals, workspace trust & UX polish:** propagate policy-refusal metadata to suppress spurious failure toasts, keep `scope=session` workspace trusts in memory as ephemeral, show 1-line copyable `.rax/mcp.json` parse-error hints in the Workspace Trust modal, display accurate Autonomics bot counts, auto-close token popovers, and enforce headless layout-bounds checks for toast, composer, and Inspector.
