---
"@reactive-agents/cortex": patch
"@reactive-agents/svelte": patch
---

Cortex screens no longer overflow their container on a phone or in the narrow run layout. The run inspector Summary (configuration values, long tool names, cost by purpose) fits its panel, and the same stretched-grid-column defect is fixed on the run view, Beacon, Settings, Failures, the Lab builder (its section list now stacks above the form on a phone), the runs list (phone-width columns), the tool failure table, eval expectation rows, record fields (the value picker no longer fills the row) and the run header's "Stopped by budget" chip. In `@reactive-agents/svelte`, `FieldRow` controls wrap instead of overflowing, and the composer's key-hint line fades at its clip edge.
