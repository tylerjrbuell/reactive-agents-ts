---
name: cortex-orchestration
description: Scaffold, update, simulate, run, list, or delete persistent Cortex Autonomics, zero-token triggers, fleet peers, and workers via flat Cortex Chat tools.
---

# Cortex Orchestration

Scaffold persistent Autonomics (`BotHome` manifests in `cortex_agents`) in minimal flat calls.

## Cortex Chat Tools (Default)

- `list_autonomics` — inspect existing ids and status first
- `create_autonomic` / `update_autonomic` — SOUL/systemPrompt, prompt, model, policy, schedule, pause/enable
- `simulate_autonomic_trigger` / `run_autonomic_now` — 0-token dry-run or manual run
- `delete_autonomic` (**approval-gated**) — permanently delete
- `list_triggers` / `upsert_trigger` / `toggle_trigger` / `simulate_trigger` / `delete_trigger` (**approval-gated**) — zero-token triggers (`presetId`: `notion-delta-poll`, `notion-webhook`, `github-etag-poll`, `linear-delta-poll`, `slack-socket`, `local-fs-watch`; kinds: `delta_poll`, `socket`, `webhook`, `local_watch`, `schedule`)
- `list_fleet_bots` / `get_bot_team` / `update_bot_team` (**approval-gated**) / `delegate_plan` — peers & governed delegation
- `spawn_worker` / `list_workers` / `message_worker` / `stop_worker` / `clear_completed_workers` — subagent workers (`child <= parent`)

Never invent or call `shell`/`rax` unless `shell-execute` is actually in your tool list.

## Shell-Only Alternative (`rax` CLI)

Only when `shell-execute` is in your tool list:

- `rax agent-context` · `rax autonomic trigger-options | create | list | runs` · `rax bot create | list | item`

## Flow (Flat Calls)

1. `list_autonomics({})`
2. `create_autonomic({ id, name, systemPrompt, prompt, provider, model, policyPosture: "deny", allowedTools })`
3. `upsert_trigger({ autonomicId, name, kind: "delta_poll", presetId: "notion-delta-poll", authSecretRef: "NOTION_TOKEN" })` (never pass raw secrets; dry-run with `simulate_trigger`).
4. Optional: `update_bot_team` or `spawn_worker`. Never bypass approval for deletes.
