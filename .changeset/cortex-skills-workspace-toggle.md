---
"@reactive-agents/cortex": patch
---

Cortex can switch off the default workspace skill folders (`.agents/skills`, `.claude/skills`, `.<agentId>/skills`), so a large skill set no longer fills the context window with a skill catalog. The Lab Skills section has a "Scan workspace skill folders" checkbox and the chat `/skills` picker has the same toggle; both are on by default. Off maps to `withSkills({ workspace: false })`: extra folders, the home folder (with global) and learned skills still load. The setting carries through desk runs, chat, gateway agents, the skills listing and the agent file export and import.
