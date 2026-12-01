---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

**Breaking:** `StreamCancelled.reason` is now always a string. Migration: read `event.reason` as text; code that read `event.reason.message` must drop `.message`.

Before, a `RunHandle.terminate()` or an aborted signal put the AbortError object into it (JSON output showed `{line,column,sourceURL}`). It is now the `reason` passed to `terminate({ reason })`, else the reason of an earlier `stop({ reason })`, else a string your own `AbortController.abort("…")` used, else `"Cancelled"`. `stop()` and `terminate()` no longer drop `opts.reason`.

`.withDurableRuns()` without `.withReasoning()` no longer warns "the run will NOT checkpoint". Every run goes through the kernel, so those runs checkpoint and resume like any other; the warning was false.
