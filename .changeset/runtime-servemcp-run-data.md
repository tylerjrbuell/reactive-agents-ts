---
"@reactive-agents/runtime": minor
---

`agent.serveMCP()` (stdio and HTTP) now reports the run's own data in the MCP result's `structuredContent`. A default `run_agent` call returns the answer and the `runId`. A call with `include` can also ask for `receipt` (the trust receipt as a JSON object), `tool_calls` (tool names in call order) and `unknowns` (what an abstention said was missing, else the contract criteria left outstanding). Fields the run did not produce are left out. The run result carries no source list, so `sources` is not reported.

`agent.serveMCP()` also takes an optional `responseFormat` (`'text'` or `'json'`). With `'json'` the text content block carries the JSON serialization of `structuredContent` (`answer`, `runId`, ...), so a text-only host can pipe it to `jq`. The default stays the plain answer text.
