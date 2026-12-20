---
name: cortex-orchestration
description: Create, update, simulate, run, list, or delete persistent Cortex Autonomics and bots. Use CLI (rax) when shell is available, or the 6 flat chat tools in Cortex Chat.
---

# Cortex Orchestration

Orchestrate persistent Autonomics (`BotHome` manifests in `cortex_agents`) with minimal tokens.

## Choose Your Surface

- **Shell/CLI available:** use `rax` commands:
  - `rax agent-context` — inspect active workspace and config
  - `rax autonomic trigger-options | create | list | runs`
  - `rax bot create | list | item`
- **Cortex Chat (no shell):** use the 6 flat tools:
  - `list_autonomics` — read-only; call first to inspect ids and status
  - `create_autonomic` — create a new autonomic (5-field cron for schedules)
  - `update_autonomic` — modify prompt, model, trigger, policy, or pause/enable
  - `simulate_autonomic_trigger` — read-only, zero-token trigger dry-run
  - `run_autonomic_now` — trigger one manual run
  - `delete_autonomic` — permanently delete (**always requires user approval**)

## Rules

1. Call `list_autonomics` before updating, running, or deleting.
2. Keep tool arguments flat (strings, booleans, string arrays — no nested JSON).
3. Dry-run trigger changes with `simulate_autonomic_trigger` before saving.
4. Never bypass approval for `delete_autonomic`.

## Examples

List existing autonomics:
`list_autonomics({})`

Create a weekday schedule autonomic:
`create_autonomic({ id: "daily-digest", name: "Daily Digest", prompt: "Summarize overnight updates.", provider: "ollama", model: "qwen3:4b", triggerMode: "schedule", schedule: "0 9 * * 1-5", policyPosture: "deny", allowedTools: ["web-search"] })`

Pause an autonomic:
`update_autonomic({ id: "daily-digest", enabled: false })`
