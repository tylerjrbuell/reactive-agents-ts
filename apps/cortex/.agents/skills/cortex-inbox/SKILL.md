---
name: cortex-inbox
description: List pending Cortex Bot Inbox DecisionGates, WorkItems, and durable waits, and resolve gates with user approval.
---

# Cortex Inbox

Inspect and resolve Cortex Bot Inbox items using these 2 flat tools:

- `list_inbox_items` — read-only; list pending `DecisionGate`s, `WorkItem`s, and active waits (optional `agentId`, `status`, `limit`)
- `resolve_decision_gate` — resolve a pending gate with `gateId`, `action` (`approve` | `deny` | `answer`), and optional `note` or `answer` (**requires user approval**)

## Rules

1. Call `list_inbox_items` first to inspect exact `gateId` and `workItemId` values.
2. Never bypass approval for `resolve_decision_gate`.
3. Keep arguments flat.
