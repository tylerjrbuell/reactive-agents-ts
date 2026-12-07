---
"@reactive-agents/cortex": patch
---

The Lab builder's Sub-agents section now sets the full `.withDynamicSubAgents` delegation policy: the model a spawned agent runs on, the models the parent's LLM may pick per spawn (`allowedModels`), and `tools.allow` / `tools.deny` for the tools a spawned agent may use. The values travel through desk runs, chat sessions, gateway agents, saved config and agent-file import/export to the built agent.
