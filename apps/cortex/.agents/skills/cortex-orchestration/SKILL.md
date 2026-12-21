---
name: cortex-orchestration
description: Scaffold, update, simulate, run, list, or delete persistent Cortex Autonomics, zero-token triggers, fleet peers, and workers via flat Cortex Chat tools.
---

# Cortex Orchestration

Scaffold Autonomics (`BotHome` manifests in `cortex_agents`) in minimal flat calls.

## Cortex Chat Tools (Default)

- `list_autonomics` — inspect existing ids & status first
- `create_autonomic` / `update_autonomic` — SOUL, prompt, model, policy, schedule, pause/enable
- `simulate_autonomic_trigger` / `run_autonomic_now` — 0-token dry-run or manual run
- `delete_autonomic` (**approval-gated**) — permanently delete
- `list_triggers` / `upsert_trigger` / `toggle_trigger` / `simulate_trigger` / `delete_trigger` (**approval-gated**) — triggers (`notion-delta-poll`, `notion-webhook`, `github-etag-poll`, `linear-delta-poll`, `slack-socket`, `local-fs-watch`)
- `list_connector_resources` / `create_connector_trigger` — MCP discovery & triggers
- `list_fleet_bots` / `get_bot_team` / `update_bot_team` (**approval-gated**) / `delegate_plan` — peers & delegation
- `spawn_worker` / `list_workers` / `message_worker` / `stop_worker` / `clear_completed_workers` — workers (`child <= parent`)
- `pin_memory` / `tidy_memory` / `memory_graph` — pinned core, 0-token tidy, graph

Never invent or call `shell`/`rax` unless `shell-execute` is actually in your tool list.

## Shell-Only Alternative (`rax` CLI)

Only when `shell-execute` is available:
- `rax agent-context` · `rax autonomic trigger-options | create | list | runs` · `rax bot create | list | item`

## Flow (Flat Calls)

1. `list_autonomics({})`
2. `create_autonomic({ id, name, systemPrompt, prompt, provider, model, policyPosture: "deny", allowedTools })`
3. `upsert_trigger({ autonomicId, name, kind: "delta_poll", presetId: "notion-delta-poll", authSecretRef: "NOTION_TOKEN" })` (test with `simulate_trigger`).
4. Optional: `update_bot_team`, `spawn_worker`, or `tidy_memory`. Never bypass delete approval.
