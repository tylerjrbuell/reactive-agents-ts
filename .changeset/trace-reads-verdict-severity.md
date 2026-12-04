---
"@reactive-agents/trace": patch
"@reactive-agents/diagnose": patch
---

`rax-diagnose` and the trace readers now read the verifier verdict's `severity` (and per-check `severity`). A verdict with `verified: false` and severity `warn` is "verified with warnings, never gated": it no longer counts as a verifier rejection in `traceStats`, no longer feeds the fabrication-veto or false-veto attribution reasons, and no longer lists its advisory check as a failing check in `cause`. Traces recorded before the field existed read exactly as before. New exports: `verdictRejected`, `verdictWarned`, `checkFailed`.
