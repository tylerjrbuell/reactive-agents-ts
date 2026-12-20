---
name: cortex-lab
description: Inspect and manage saved Lab agents, library/workspace/living skills, and eval sets/cases in Cortex. Mutating actions are approval-gated.
---

# Cortex Lab

Manage Cortex Lab agents, skills, and evals safely with these 8 flat tools:

- `list_lab_agents` — compact summaries of saved Lab/gateway agents (never returns secrets, env, headers, or tokens)
- `save_lab_agent` — create or update a saved Lab agent configuration (**requires user approval**)
- `delete_lab_agent` — permanently delete a saved Lab agent (**requires user approval**)
- `list_skills` — list SQLite library skills and filesystem skill summaries (bounded limit)
- `delete_skill` — permanently delete a SQLite library skill by id (**requires user approval**)
- `set_agent_skill_mode` — set a living agent skill evolution mode (`auto`, `suggest`, or `locked`; **requires user approval**)
- `list_eval_cases` — list saved eval sets and cases with latest verdicts (bounded limit)
- `run_eval_case` — start a graded eval run for a saved case (**requires user approval**)

## Rules

1. Read first (`list_lab_agents`, `list_skills`, `list_eval_cases`) before proposing changes.
2. Never request, store, or echo API keys, tokens, cookies, headers, or env secrets.
3. All mutating tools require explicit user approval.
