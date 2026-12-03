---
"@reactive-agents/reactive-intelligence": patch
---

Skill discovery can skip the default workspace skill dirs. A large `.agents/skills` or `.claude/skills` folder no longer has to fill the skill catalog in the system prompt.

- `discoverSkills` and `skillScanPaths` accept `workspace?: boolean` (default `true`). With `workspace: false` they skip `<root>/.<agentId>/skills`, `<root>/.agents/skills` and `<root>/.claude/skills`. Explicit `paths` are still scanned, and so are the user-global dirs when `global: true`. A default dir you list in `paths` is still scanned.
- `SkillResolverConfig` accepts `includeWorkspace?: boolean` (default `true`) and passes it to discovery.

With the option left unset, discovery scans the same dirs as before.
