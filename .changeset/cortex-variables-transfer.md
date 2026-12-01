---
"@reactive-agents/cortex": minor
---

Global variables now travel with agents and prompts, and chat uses them. Agent exports (Agent Spec file, TypeScript) and prompt files can optionally bundle the non-secret variables they reference (an "Include referenced variables" switch, off by default; secrets are written as names only, never values). Agent, prompt and variables-file imports share one Variables plan that reports how each referenced variable is satisfied (agent, global, built-in, missing) and lets you create it, keep or replace on a name collision, save it under a new name, skip it, or map it to an existing variable; prompts and their variables save in one transaction. Lab > Variables can export and import the whole list as a versioned `cortex-variables` file. Chat sessions now resolve `{{globals}}` and built-ins in the persona, system prompt and task context like runs do (unresolved tokens warn in the session info, a secret outside MCP settings is refused).
