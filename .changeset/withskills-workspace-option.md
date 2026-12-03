---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

`.withSkills({ workspace: false })` keeps the default workspace skill dirs out of the skill catalog. With many skills in `.agents/skills` or `.claude/skills`, the `<available_skills>` list no longer has to fill the context window.

- `workspace: false` skips `<root>/.<agentId>/skills`, `<root>/.agents/skills` and `<root>/.claude/skills`. Explicit `paths`, the user-global dirs (with `global: true`) and learned skills still load. `{ workspace: false }` with no `paths` is valid and gives an empty filesystem catalog.
- The key is part of `SkillsOptions` (also `RuntimeOptions.skills`) and the agent config / agent file `skills` schema, and it round-trips through `toConfig()`.
- `run-started.config.skills` records `workspace: false` when set, and its `roots` list only the dirs actually scanned.

```ts
const agent = await ReactiveAgents.create()
  .withSkills({ workspace: false, paths: ["./team-skills"] })
  .build();
```

With the option left unset, discovery scans the same dirs as before.
