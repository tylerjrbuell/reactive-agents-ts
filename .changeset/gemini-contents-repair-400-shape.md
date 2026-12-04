---
"@reactive-agents/llm-provider": patch
---

Gemini: a history built on another provider (a chat session that switched provider mid-session) no longer reaches Gemini in a shape that answers `400 INVALID_ARGUMENT`. Parallel tool results merge into one user content, a tool result without `toolName` takes its name from its call id, an unanswered call or an orphan result becomes text, and empty text parts are dropped. A Gemini 400 now ends with a one-line request shape (`[request shape: model=… contents=N roles=U,C,F,U tools=N thinking=on|off …]`, no prompt text) so the next one can be traced.
