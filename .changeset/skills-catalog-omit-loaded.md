---
"@reactive-agents/runtime": patch
---

The `<available_skills>` catalog no longer lists skills the run already loaded in full (Item 244).

A skill pinned with `.withSkills({ activate })` or `run(task, { skills: { activate } })`, or auto-activated for the task, was injected as `<skill_content>` and also listed in the catalog with an instruction to load it. Models then called `activate-skill` for a skill they already had, wasting an iteration. The catalog now lists only skills that are not already loaded, and is empty (no `<available_skills>` block) when every skill is loaded. `activate-skill` still answers "already loaded" for pinned skills.
