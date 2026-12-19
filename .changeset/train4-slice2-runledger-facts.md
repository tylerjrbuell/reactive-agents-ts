---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

Add Effect.Schema-validated, replayable `WorkItem`, `DecisionGate`, and `StimulusEvaluated` facts and durable ledger operations onto the existing C1 `RunStore` (`runs.db`, Train 4 Slice 2): `WorkItem` state machine (`planned`, `in_progress`, `waiting`, `needs_you`, `done`, `cancelled`) with `expectedVersion` optimistic concurrency (`WorkItemVersionConflictError`) and append-only transition replay; `DecisionGate` linked to `WorkItem` with single-active-question enforcement, key-order-independent idempotent answering, and Arc 2 `run_approvals` / `run_interactions` sync; and immutable `StimulusEvaluated` persistence + filtered chronological replay queries across all 7 stimulus outcomes.
