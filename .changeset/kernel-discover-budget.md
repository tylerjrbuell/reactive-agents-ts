---
"@reactive-agents/reasoning": patch
---

The kernel now passes the run's tool schema budget to `discover-tools`, so one call loads only the tools whose schemas fit that budget. The budget is the same one the tool schema allocator uses: `.withTools({ schemaBudget })`, else the context profile's `toolSchemaBudget`, else 4,000 tokens. Before, discovered tools were added outside the budget, and one run grew from 3 visible tools to 84.

`discover-tools` now ranks the meta tools the harness offers in the run, such as `recall` and `find`. A query like `"recall"` returns the `recall` tool instead of listing the whole catalog.
