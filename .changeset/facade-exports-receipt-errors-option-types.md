---
"reactive-agents": minor
"@reactive-agents/runtime": minor
---

More of the API is importable from `reactive-agents`, so these no longer need an import from `@reactive-agents/runtime` or `@reactive-agents/core`:

- Receipt signing: `generateReceiptKeyPair`, `signReceipt`, `verifyReceipt`, and the types `TrustReceipt` and `ReceiptSigningOptions`.
- Error classes you can catch by class: `BuildValidationError` (thrown by `build()` under `.withStrictValidation()`; read `.failures`) and `AgentStreamCollectError` (thrown by `AgentStream.collect()`).
- Types you name in your own code: `ChatReply`, `ChatOptions`, `SessionOptions`, `AgentSession`, `RunHandle`, `ReasoningOptions`, `ToolsOptions`, `MemoryOptions`, `GuardrailsOptions`, `AgentPersona`, `MCPServerConfig`, `GatewayHandle`, `TaskContract`.

`@reactive-agents/runtime` now also exports the types `ReceiptSigningOptions`, `TrustReceipt` and `TaskContract`.

`AgentSession` is exported as a type only; get a session from `agent.session()`.

No behavior changes.
