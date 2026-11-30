---
"@reactive-agents/cortex": minor
---

Cortex Lab: Export → Agent file (JSON) now writes an Open Agent Spec agent file (`<name>.agent.json`), built by the framework's `agentConfigToAgentSpec` from the same config Cortex runs, so the same file loads in code (`loadAgentFile`), in `rax` and back in the Lab. Like the TypeScript export, it lists the Cortex-only settings it leaves out. No secrets are written: saved provider keys stay out, and MCP credentials are references. For Ollama the file carries the endpoint Cortex uses.

Lab Import reads an Open Agent Spec document, a plain AgentConfig JSON, or a Lab config (the old `{ name, config }` export and the panel's own export still load). Settings with a Builder control land in that control; everything else stays under All framework options, so the imported agent builds the same as the file. MCP servers attach to saved Cortex servers with the same name. After an import the Lab lists what did not carry over: tools defined in code, MCP servers Cortex has not saved, secret references (Cortex never reads secrets from a file), fields with no setting, and the file's model endpoint. A `Flow` document is refused with the framework's reason. Loading a saved agent into the Builder now keeps the skills "global" switch.
