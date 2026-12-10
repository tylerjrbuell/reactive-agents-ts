---
"@reactive-agents/trace": patch
"@reactive-agents/diagnose": patch
---

Trace loading now validates each event against a schema for its kind: field types and nested shapes, not only that required fields exist. `parseTrace`/`loadTrace` skip a line whose payload does not match (for example a `run-completed` whose `outcome.verdict.accepted` is not a boolean) and count it on the new `Trace.skipped` (`{ "schema:<kind>": n, "invalid-json": n, "unknown-kind": n, "not-an-event": n, "duplicate-seq": n }`), so a malformed line can no longer skew diagnosis silently. New export `checkTraceEvent(value)` says why one value was rejected; `isTraceEvent` keeps its signature with the stricter check. `rax-diagnose cause` prints a `skipped` line (and `skippedLines` in `--json`) when the trace had lines it did not load. Measured on 4,700 recorded traces (221,846 lines): 32 lines newly skipped (0.014%), all carrying enum values that older builds wrote and later removed; no cause or attribution label changed.
