---
"@reactive-agents/cortex": patch
---

Approving a tool of an MCP server the agent loaded in the same chat turn now resumes the run and calls the tool. Before, the approval failed with "An error has occurred".

It also works when Cortex restarted between the question and your approval: the servers a waiting turn had loaded are connected again.

The agent's instructions now name every enabled MCP server, without tool counts and without saying which ones are connected.
