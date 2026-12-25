---
"@reactive-agents/runtime": patch
"@reactive-agents/tools": patch
"@reactive-agents/cortex": patch
---

A person can answer a sub-agent's approval request, and the answer takes effect.

- cortex: Approve and Deny reach a waiting sub-agent in chats, desk runs and bots with durable runs, where they answered "not found" and the turn hung. Bots on channels and delegated peers list such a request too. Deleting a chat, stopping a bot or shutting the server down ends a run whose sub-agent waits.
- tools: an approved shell, MCP or custom tool call of a sub-agent runs. It was refused a second time when it was forwarded to the parent. The approval covers that one call, once, in the run it was given in; a policy deny still wins.
- runtime: `agent.stopRun()` and a run handle's `stop()` end the wait of a sub-agent. The run hung until someone answered.
