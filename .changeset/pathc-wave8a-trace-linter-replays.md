---
"@reactive-agents/trace": patch
"@reactive-agents/cli": patch
---

Path C Wave 8a:
- Add shared zero-token deterministic trace invariant linter (`lintTraceEvents`, `lintTraceFile`, `clusterTraceLintResults`) to `@reactive-agents/trace`, covering 10 invariant rules across all 7 live Cortex root causes fixed in Waves 7a/7b and Path C invariants (`turn0-surface-bloat`, `prefix-hash-drift`, `utility-thinking-runaway`, `silent-tool-extraction-stall`, `shell-error-marked-ok`, `premature-low-pressure-masking`, `false-success-zero-ok-or-rejected`, `empty-args-repeat`, `short-horizon-todo-thrash`, `uninspected-spill-verified`).
- Add `rax diagnose lint <trace-file-or-dir> [--json] [--strict]` CLI subcommand in `@reactive-agents/cli` calling `@reactive-agents/trace` directly with plain-text and machine-readable JSON cluster output and CI exit codes.
