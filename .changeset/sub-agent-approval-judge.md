---
"@reactive-agents/runtime": patch
---

A sub-agent runs under the approval policy its parent resolved: a tool posture such as `answer-for-me`, the judge model and the judge timeout apply to its calls too. A sub-agent waits for a person only when you set `mode: "detach"` yourself; the `detach` a durable agent uses by default is not passed on.
