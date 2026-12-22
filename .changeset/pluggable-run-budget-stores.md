---
"@reactive-agents/cost": minor
"@reactive-agents/runtime": minor
---

Pluggable run and budget stores (#313, slice 1).

`.withDurableRuns({ store })` accepts a custom `RunStore`; with a store set, the agent never creates `<dir>/runs.db`. `.withCostTracking({ store })` accepts a custom `BudgetStore`, so agents that share a store share daily and monthly spend. Both default to the existing SQLite stores, and every existing call signature is unchanged. A live store is not serializable, so `toConfig()` omits it.

New exports: `BudgetStore` and `makeInMemoryBudgetStore` (`@reactive-agents/cost`, with `BudgetDb` kept as an alias), and `makeInMemoryRunStore` / `InMemoryRunStoreLive` (`@reactive-agents/runtime`). `CostServiceOptions.store` takes precedence over `dbPath`.

Adapter authors get reusable conformance suites: `runBudgetStoreContract` from `@reactive-agents/cost/testing` and `runRunStoreContract` from `@reactive-agents/runtime/testing`. Both run in this repo against SQLite and the in-memory store. Postgres and Redis adapters are slice 2.
