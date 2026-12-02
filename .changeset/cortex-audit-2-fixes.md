---
"@reactive-agents/cortex": patch
---

Cortex fixes from a second browser audit:

- Dismissing, approving, denying or answering a paused chat turn now ends its run row. The pending turn holds the durable run id, but a run row is keyed by the ingest task id, so the old close matched nothing and the run stayed `awaiting-*`. The row is now found through the chat session.
- A plain conversational chat turn no longer creates a phantom run named `chat` (the framework publishes its `ChatTurn` events under a placeholder task id). A leftover open `chat` run is ended at boot; nothing is deleted.
- A trace-only run page no longer requests the missing cost breakdown, shows the provider, model and strategy from the trace, and reads cost and duration as unknown instead of $0.00.
- The Extra directories editor says when a path is already listed.
- The top-bar logo link meets the 24px target size.
- A `{{name}}` placeholder in a URL path stays literal in prompt snapshots and exports instead of being percent-encoded.
- Unused imports removed from the server build.
- `dev-stack` with no subcommand prints usage and exits non-zero instead of starting a server on :4321 against live data. A start on :4321 or on the live data dir needs `--live`. `bun start` now runs `dev-stack.ts run --live`.
