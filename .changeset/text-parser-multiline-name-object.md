---
"@reactive-agents/tools": patch
---

The assistant-text tool-call parser reads more of what small models print, and runs less of what they only offer:

- A fenced `name {` multi-line object `}` (for example `file-read {\n  path: "/abs/a.ts"\n}`) is now a tool call, in any fence language, with an optional comment line before it. The name must be an offered tool, and the args go through the one argument grammar. Before this, the reply read as prose and could pass as a final answer. An assignment such as `const x = file-read { … }` is an embedded call and follows the embedded-call rule.
- A reply that offers alternative calls (`A`, then an `or` / `# or` / `Alternatively` line, then `B`) no longer runs every option. It runs none and is reported as an unparseable call, so the model is asked to pick one and it cannot pass as a final answer.
- `ResolverToolHint` takes an optional `effect` (`toolEffect(def)`: `"read"`, `"write"` or `"unknown"`). An embedded call to a declared read-only tool now runs whatever its risk level, and an embedded call to a declared writer is always refused. An undeclared effect keeps the `riskLevel: "low"` rule. MCP tools count as read-only only when the operator trusts the server's `readOnlyHint`.
