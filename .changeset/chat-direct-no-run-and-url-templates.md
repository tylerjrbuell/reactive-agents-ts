---
"@reactive-agents/runtime": patch
---

A direct chat turn (answered by the model without tools, `routedVia: "direct-llm"`) no longer publishes its `ChatTurn` events under the placeholder run id `"chat"`. It starts no run, so both events now carry `taskId: ""`. Apps that file events by `taskId` no longer create a phantom run named `"chat"` that never ends. Turns that start a run still carry that run's id.

`redactUrlSecrets` (and the config exports that use it) now keeps the parts of a URL it does not redact exactly as written. A `{{name}}` template placeholder in the path stays `{{name}}` instead of coming back percent-encoded as `%7B%7Bname%7D%7D`; for example `https://h/{{a}}/key/abc` becomes `https://h/{{a}}/key/[redacted]`. What counts as a secret is unchanged.
