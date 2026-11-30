---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

Security: `agent.serveA2A()` no longer sends a run's error text to remote A2A callers.

- A run that fails with an `error`, or whose `run()` rejects, now ends as a failed A2A task with the status message "Agent run failed". An abstaining run keeps its "Agent declined to complete the task: <reason>" wording. This matches `agent.serveMCP()`.
- The error detail goes to the new `serveA2A({ onError })` option. It receives the `run()` rejection or the result's `error` string, and defaults to one line on stderr (`[serveA2A] agent run failed: ...`).
