---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

Security: `agent.serveMCP()` no longer sends a run's error text to remote MCP callers, and a disconnect now stops the run.

- A run that fails with an `error` reaches the MCP caller as the generic tool error "Agent run failed". An abstaining run keeps its "Agent declined to complete the task: <reason>" wording. The error detail goes to the new `onError` option, which defaults to one line on stderr. A `run()` rejection takes the same path. `agent.serveA2A()` gets the same treatment (see the serveA2A changeset).
- The MCP call's abort signal (a host cancel, a closed connection, or `stop()`) is passed to `run()`, which interrupts the run. Durable agents (`.withDurableRuns()`) and plan runs do not honor it yet.
- `serveMCP()` takes `maxConcurrentRuns` (default 4; over HTTP the limit spans all requests) and `onError` on both transports and forwards them to `@reactive-agents/mcp-server`. `@reactive-agents/runtime` exports their type as `ServeMcpRunOptions`.
- `run(input, { signal })` is new: aborting the signal interrupts the run the way `terminate()` does.
