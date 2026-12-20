---
name: cortex-runs
description: List, inspect, cancel, rerun, or delete Cortex runs with bounded summaries, cost breakdown, failure cause, and lineage.
---

# Cortex Runs

Inspect and manage Cortex runs using these 5 flat tools:

- `list_runs` — read-only; list recent runs (optional `status`, `limit`, `query`)
- `get_run_summary` — read-only; bounded status, cost, failure cause (`rax diagnose`), and lineage (no raw trace blobs)
- `cancel_run` — stop/terminate a run (**requires user approval**)
- `rerun_run` — rerun from saved config with optional `provider`/`model`/`strategy`/`maxIterations` (**requires user approval**)
- `delete_run` — permanently delete a run (**requires user approval**)

## Rules

1. Call `list_runs` or `get_run_summary` before mutating a run.
2. Never bypass approval for `cancel_run`, `rerun_run`, or `delete_run`.
3. Keep arguments flat (strings and numbers only).
