---
"@reactive-agents/cortex": patch
"create-reactive-agent": patch
"reactive-agents": patch
---

- Cortex: Bot worker chats and Bot run tokens on `/api/ops` default the peer message sender to the calling Bot and reject any other sender. An unknown parent Bot on `worker.*` operations now returns `not-found` and points to `autonomic.list`.
- Cortex: Chat shows a live status with elapsed time while a turn has no answer yet ("Loading model" only for a local Ollama call with nothing back, otherwise "Thinking"). Elapsed time survives rejoining a live run.
- create-reactive-agent: the structured-output template pins the same `effect` range as the framework.
- reactive-agents: updated package description.
