---
name: cortex-orchestration
description: Create, update, simulate, run, list, or delete persistent Cortex Autonomics and bots. Use the 6 flat Cortex Chat tools first, or rax CLI only when shell-execute is available.
---

# Cortex Orchestration

Orchestrate persistent Autonomics (`BotHome` manifests in `cortex_agents`) with minimal tokens.

## Cortex Chat Tools (Default)

Use these 6 flat tools directly:

- `list_autonomics` — read-only; call first to inspect ids and status
- `create_autonomic` — create a new autonomic (5-field cron for schedules)
- `update_autonomic` — modify prompt, model, trigger, policy, or pause/enable
- `simulate_autonomic_trigger` — read-only, zero-token trigger dry-run
- `run_autonomic_now` — trigger one manual run
- `delete_autonomic` — permanently delete (**always requires user approval**)

Never invent or call `shell`/`rax` unless `shell-execute` is actually in your tool list.

## Shell-Only Alternative (`rax` CLI)

Only when `shell-execute` is in your tool list:

- `rax agent-context` — inspect active workspace and config
- `rax autonomic trigger-options | create | list | runs`
- `rax bot create | list | item`

## Rules

1. Call `list_autonomics` before updating, running, or deleting.
2. Keep tool arguments flat (strings, booleans, string arrays — no nested JSON).
3. Dry-run trigger changes with `simulate_autonomic_trigger` before saving.
4. Never bypass approval for `delete_autonomic`.

## Examples

List: `list_autonomics({})`

Create: `create_autonomic({ id: "daily-digest", name: "Daily Digest", prompt: "Summarize overnight updates.", provider: "ollama", model: "qwen3:4b", triggerMode: "schedule", schedule: "0 9 * * 1-5", policyPosture: "deny", allowedTools: ["web-search"] })`

Pause: `update_autonomic({ id: "daily-digest", enabled: false })`
