---
"@reactive-agents/mcp-server": minor
---

An agent served over MCP is self-describing and bounded per run.

A run now has a wall-clock budget, `runTimeoutMs` (default five minutes, at most 2147483647 ms). A run past it gets the `Agent run timed out` tool error, its `signal` aborts, and its run slot is freed. The timeout detail goes to `onError`.

The `run_agent` description ends with the run limits (input length, `maxConcurrentRuns`, `runTimeoutMs`), so a host model reads them at tool-list time.

The server exposes an `agent://card` resource. It serves the `card` option when a host passes one, otherwise name, description, version, tool and limits.

A successful run returns `structuredContent` next to the unchanged text: `answer`, plus `sources`, `tool_calls` and `unknowns` when the executor reports them. The tool advertises a matching `outputSchema`. The `{ output, success }` executor contract and the `run_agent` input schema are unchanged.
