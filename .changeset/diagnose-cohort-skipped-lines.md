---
"@reactive-agents/diagnose": patch
"@reactive-agents/trace": patch
---

`rax-diagnose cause --all` and `attribute --all` now report the trace lines the loader skipped (bad JSON, unknown kind, or a payload that fails its event schema). The text report adds a `skipped` line with the total and the count per reason. It leaves out `duplicate-seq` lines, which are second copies of events that did load. `--json` adds `skippedLines` (`total`, `traces`, `byReason`) to the cohort result, and each run whose file lost lines carries its own `skippedLines`. A run whose `run-completed` line was dropped reads as an incomplete trace, so this count is what shows such a diagnosis is missing data. Single-run `attribute` now names skipped lines the same way `cause` does. New in `@reactive-agents/trace`: `sumSkippedLines` and `SkippedLineTotals`.
