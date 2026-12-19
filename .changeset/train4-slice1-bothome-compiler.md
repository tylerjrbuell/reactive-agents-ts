---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

Add Effect.Schema-validated `BotHome` manifest (`BotHomeManifestSchema`) and pure deterministic `compileBotHomePolicy()` compiler (Train 4 Slice 1), compiling declarative bot autonomy (tool allow/deny/require-approval rules, per-tool call/cost budgets, identity principal, cost limits, quiet hours/wake shape, and opt-in default-off `triageModel`/`workModel` seam) directly into the shipped `withPolicy({ tools })` / `ToolPolicyGate` / `IdentityService` / `CostService` configuration fail-closed.
