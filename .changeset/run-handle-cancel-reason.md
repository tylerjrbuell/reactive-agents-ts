---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

`StreamCancelled.reason` is now always text. Before, a `RunHandle.terminate()` or an aborted signal put the AbortError object into it (JSON output showed `{line,column,sourceURL}`). It is now the `reason` passed to `terminate({ reason })`, else the reason of an earlier `stop({ reason })`, else a string your own `AbortController.abort("…")` used, else `"Cancelled"`. `stop()` and `terminate()` no longer drop `opts.reason`.

`.withDurableRuns()` without `.withReasoning()` no longer warns "the run will NOT checkpoint". Every run goes through the kernel, so those runs checkpoint and resume like any other; the warning was false.

The `reactive-agents` package now also exports `AgentSpecAgentSchema`, `AGENT_SPEC_MAX_READ_VERSION`, `AGENT_SPEC_METADATA_KEY` and `AGENT_SPEC_METADATA_VERSION`, as `@reactive-agents/runtime` does.
