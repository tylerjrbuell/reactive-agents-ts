---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

`builder.runOnce(input)` now has the same input and result types as `agent.run(input)`. It accepts a `TaskInput` (plain text, or typed content parts such as an image), and with `.withOutputSchema()` its result carries the typed `object`. Before this, `runOnce` was typed as `(input: string) => Promise<AgentResult>`, so the one-shot path rejected multimodal input at compile time and `result.object` was not on the result type. Run-time behavior is unchanged, and callers that pass a string compile as before.
