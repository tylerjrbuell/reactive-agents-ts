---
name: cortex
description: Inspect and manage Cortex bots, triggers, runs, inbox gates, fleet teams, workers, memory, MCP servers, skills, Lab agents, evals, and settings via the cortex tool.
---

# Cortex Control Plane

Call the `cortex` tool with `op` set to a `noun.verb` operation ID and optional `input` fields.
Always call a `*.list` or `*.get` op first to inspect existing IDs before updating, deleting, or resolving resources.
Never invent shell commands unless `shell-execute` is explicitly available in your tool list.

## Interactive Offer Cards (--offer and offer: true)

When proposing a new autonomic bot, reflex trigger, MCP setup, worker spawn, team update, Lab save, or settings change for the user to review, prefer offering an interactive creation card instead of mutating silently or dumping raw config text.
- Via the `cortex` tool: pass `offer: true` alongside `op` and `input`. Cortex validates the fields and renders a 1-click Create or Dismiss card in Chat without mutating state until the user confirms. This works even under `read-only` posture.
- Via the `rax cortex` CLI (when shell-execute is available): pass `--offer` (for example: `rax cortex autonomic create --offer --id daily-digest --name "Daily Digest"`).
- Offerable ops: `autonomic.create`, `autonomic.update`, `reflex.create`, `reflex.update`, `reflex.toggle`, `worker.spawn`, `team.update`, `mcp.toggle`, `skills.setMode`, `lab.save`, `eval.run`, `settings.update`, `settings.setBudget`, and `runs.start`.

## Status and Runs

- `op: status.get` — server health and resource counts. No input required.
- `op: runs.list` — list recent runs. Optional input fields: `limit`, `status`.
- `op: runs.get` — inspect one run, bounded events, and cause diagnosis. Input fields: `runId`, optional `eventLimit`.
- `op: runs.assess` — failure cause assessment for a run or recent fleet facts. Optional input fields: `runId`, `limit`.
- `op: runs.start` (write) — launch a new agent run. Input fields: `prompt`, optional `provider`, `model`, `strategy`, `maxIterations`, `agentName`, `workspace`.
- `op: runs.stop` (write) — stop an active run. Input fields: `runId`.
- `op: runs.delete` (destructive, approval-gated) — permanently delete a run. Input fields: `runId`.

## Autonomics (Bots) and Reflexes (Triggers)

Ontology aliases: Autonomic = Bot (a persistent agent with a soul, posture, and policy).
Ontology aliases: Reflex = Trigger/Automation (a rule that fires runs on schedules, events, polls, watches, or webhooks).

When creating a new Autonomic via `autonomic.create` (always prefer `offer: true` for user review), build a **fully functional** bot rather than a bare initial prompt:
- Include a complete `soul` covering mission and role, operating rules, autonomy boundaries (what runs autonomously vs what requires approval or escalation), and verification plus output format.
- Choose an appropriate `toolPosture` (`read-only`, `require-approval`, `edits-only`, `auto`, or `answer-for-me`), `provider`, and `model` matching the workload.
- Pair the bot with a `reflex.create` offer when the user asks for scheduled, event-driven, or polled automation.

When calling `reflex.create` (with `offer: true` for creation cards):
- Compose live reflexes from orthogonal Source, Filter, Gate, and Emit primitives rather than vendor-specific trigger types, or start from a data-driven `recipeId` shorthand (`github-pr-poll`, `github-ci-failure`, `github-etag-poll`, `linear-delta-poll`, `notion-delta-poll`, `notion-webhook`, `rss-changelog-poll`, `slack-socket`, or `local-fs-watch`) and override any field.
- Use `kind: "schedule"` (never `"cron"`) for recurring schedules, and always pass a complete `config` matching `kind`:
  - `schedule` — requires `config.cron` (5-field expression such as `0 9 * * 1-5`) or positive `config.intervalSeconds`.
  - `event` — requires non-empty `config.eventName` (for example `github.pr.opened`, `run.failed`, or a derived event emitted by another reflex) or `config.correlate`.
  - `webhook` — optional `config.webhookPath`, `config.webhook.secretRef`, `config.webhook.eventTypeHeader`, and `config.webhook.eventTypePath`.
  - `delta_poll` (alias `http_poll`) — requires `config.deltaPoll.url` (and optional `authSecretRef`, `etagHeader`, `itemsPath`, `intervalSec`).
  - `mcp_poll` — requires `config.mcpPoll.serverId` and `config.mcpPoll.toolName` (combined `owner/repo` args split automatically).
  - `local_watch` (alias `file_watch`) — requires non-empty `config.localWatch.paths`.
  - `socket` — requires `config.socket.connectUrl` or `config.socket.handshakeUrl`.
  - `condition` (alias `metric`) — requires `config.conditionMetric` and numeric `config.conditionThreshold`.
- Optional composable zero-token primitives on any source:
  - `matchers` — `logic` (`all`, `any`, `not`, `and`, `or`) over payload conditions (`eq`, `neq`, `contains`, `matches`, `glob`, `gt`, `gte`, `lt`, `lte`, `in`, `exists`) and optional nested `groups`.
  - `config.correlate` — windowed multi-event join (`mode`: `all` or `sequence`, `events` list, `windowSeconds`, optional `joinKeyPath`).
  - `flowControl` — zero-token `cooldownSeconds`, `debounceSeconds`, `dedupeKeyTemplate`, `rateLimitPerHour`, `precheckCommand`.
  - `config.emit` — fan out a derived named event (`eventName`, optional `payloadMap`, optional `stopAfterEmit` for 0-token normalizers) so multiple reflexes compose as a DAG.

- `op: autonomic.list` — list configured Cortex bots with status, policy, and run rollups. No input required.
- `op: autonomic.get` — inspect one bot and its policy audit log. Input fields: `botId`, optional `auditLimit`.
- `op: autonomic.create` (write, offerable) — create a bot manifest. Input fields: `id`, `name`, `soul` (complete SOUL instructions), optional `description`, `systemPrompt`, `prompt`, `provider`, `model`, `toolPosture`, `enabled`, `maxIterations`.
- `op: autonomic.update` (write, offerable) — update a bot by ID. Input fields: `botId`, `patch`.
- `op: autonomic.delete` (destructive, approval-gated) — delete a bot. Input fields: `botId`.
- `op: autonomic.scaffold` (write, offerable) — scaffold a 7-standard bot and reflex from a blueprint (`ci-failure-responder`, `pr-review-triage`, `connector-delta-watcher`, `scheduled-digest-monitor`, `webhook-incident-router`) with readiness validation and 0-token dry-run. Input fields: `blueprintId`, optional `overrides`, `reuseExistingBot`, `dryRun`.
- `op: autonomic.validate` — validate an existing bot and its triggers against the 7 automation standards. Input fields: `botId`.
- `op: reflex.list` — list triggers and event catalog. Optional input fields: `autonomicId`.
- `op: reflex.get` — inspect one trigger. Input fields: `triggerId`.
- `op: reflex.firings` — list recent trigger firings. Optional input fields: `autonomicId`, `triggerId`, `limit`.
- `op: reflex.simulate` — dry-run a trigger rule with zero tokens. Optional input fields: `triggerId`, `draft`, `sampleEvent`, `includeRecentStimuli`.
- `op: reflex.create` (write, offerable) — create a trigger rule. Input fields: `autonomicId`, `name` (optional with `recipeId`), `kind` (`schedule`, `event`, `webhook`, `delta_poll`, `mcp_poll`, `local_watch`, `socket`, `condition`, or `manual`), optional `recipeId`, `config` (required fields matching `kind`, plus optional `correlate` and `emit`), optional `matchers`, `flowControl`, `promptTemplate`, `enabled`.
- `op: reflex.update` (write, offerable) — update a trigger rule. Input fields: `triggerId`, `patch`.
- `op: reflex.toggle` (write, offerable) — enable or disable a trigger. Input fields: `triggerId`, `enabled`.
- `op: reflex.delete` (destructive, approval-gated) — delete a trigger. Input fields: `triggerId`.

## Bot Inbox, Fleet Teams, and Workers

- `op: inbox.list` — list durable work items, decision gates, waits, and stimuli. Optional input fields: `agentId` (bot ID filter), `status`, `gateStatus`, `outcome`, `limit`.
- `op: inbox.get` — inspect one work item and its gates/waits. Input fields: `workItemId`.
- `op: inbox.answer` (write) — answer a pending decision gate. Input fields: `gateId`, optional `decision` (`approved` or `denied`), optional `answer` (text answer for a question gate), `note`.
- `op: team.list` — list fleet bots with role, posture, model, and peer count. No input required.
- `op: team.get` — inspect a bot role, teamwork pattern, and peer delegation contracts. Input fields: `botId`.
- `op: team.update` (write) — update a bot role, teamwork pattern, or peer list. Input fields: `botId`, optional `role` (`specialist` or `orchestrator`), `pattern` (`router`, `fanout-synthesis`, or `maker-checker`), `maxParallelLegs`, `peers`.
- `op: team.delegate` (write) — an orchestrator bot hands one task to its peer bots under governed budgets. Child tool posture never exceeds the parent. Input fields: `botId` (the orchestrator), `task`, optional `pattern` (`parallel`, `sequential`, `router`, `fanout-synthesis`, or `maker-checker`; defaults to the bot's stored pattern), `maxParallelLegs` (1 to 8), `peerAssignments` (per-peer overrides, each with `peerBotId` plus optional `objective`, `verb`, `maxCostUsd`, `maxTokens`, `maxIterations`, `toolPosture`). Results show as a delegation card in the bot's Home Chat.
- `op: peer.send` (write) — send an audited message to a peer bot's Home Chat. Input fields: `fromBotId`, `toBotId`, `kind` (`question`, `handoff`, or `status`), `message`, optional `awaitReply` (defaults to true for a question, false otherwise), `timeoutMs` (reply wait, default one hour). The result holds a `messageId`; the recipient needs it to answer.
- `op: peer.reply` (write) — answer a peer message once. Input fields: `messageId` (from the `peer.send` result), `fromBotId` (must be the original recipient), `message`. The reply wakes the sender's Home Chat.
- `op: worker.list` — list persistent workers under a parent bot. Input fields: `parentBotId`.
- `op: worker.spawn` (write, offerable) — spawn a persistent worker under a parent bot. Input fields: `parentBotId`, `name`, optional `slug`, `provider`, `model`, `toolPosture`, `budgetCapUsd`, `systemPrompt`, `wakeParentOnDone` (default true). Give the worker its work with `worker.message` after it exists.
- `op: worker.message` (write) — send a directive message to a worker. Input fields: `parentBotId`, `workerId` (ID or slug), `message`.
- `op: worker.stop` (write) — stop a running worker. Input fields: `parentBotId`, `workerId` (ID or slug).
- `op: worker.clear` (destructive, approval-gated) — archive and clear completed workers. Input fields: `parentBotId`.

## Memory, MCP, Skills, Lab, Evals, and Settings

- `op: memory.graph` — inspect an agent semantic memory graph. Input fields: `agentId`, optional `limit`.
- `op: memory.pin` (write) — pin or unpin a semantic memory entry. Input fields: `agentId`, `entryId`, `pinned`.
- `op: memory.tidy` (write) — run zero-token Tier-0 memory maintenance. Input fields: `agentId`, optional `dryRun`.
- `op: mcp.list` — list configured MCP servers and cached tool counts. No input required.
- `op: mcp.test` — test connectivity and discovered tools for an MCP server. Input fields: `name`.
- `op: mcp.toggle` (write) — enable or disable an MCP server. Input fields: `name`, `enabled`.
- `op: mcp.delete` (destructive, approval-gated) — delete a saved MCP server. Input fields: `name`.
- `op: skills.list` — list library and filesystem skills. Optional input fields: `root`.
- `op: skills.setMode` (write) — set a living agent skill evolution mode (`auto`, `suggest`, `locked`). Input fields: `agentId`, `skillName`, `mode`.
- `op: skills.delete` (destructive, approval-gated) — delete a SQLite library skill. Input fields: `id`.
- `op: lab.list` — list saved Lab and Gateway agents. No input required.
- `op: lab.save` (write) — create or update a saved Lab agent. Input fields: `name`, optional `id`, `description`, `config`.
- `op: lab.delete` (destructive, approval-gated) — delete a saved Lab agent. Input fields: `agentId`.
- `op: eval.list` — list saved eval sets and cases. Optional input fields: `setId`.
- `op: eval.gate` — run the regression gate on an eval set. Input fields: `setId`.
- `op: eval.run` (write) — launch a graded run for an eval case. Input fields: `caseId`, optional `provider`, `model`, `strategy`, `maxIterations`.
- `op: settings.get` — read non-secret preferences, Ollama status, and masked provider key status. No input required.
- `op: settings.calibration` — inspect local model calibration profile and metrics. Input fields: `modelId`.
- `op: settings.update` (write) — update non-secret Cortex preferences. Input fields: `patch`.
- `op: settings.setBudget` (write) — create or update a spend budget limit. Input fields: `scope`, `period`, `limitUsd`, optional `budgetId`, `target`, `enabled`.
- `op: trust.list` — list scoped trust grants and recent-run suggestions. Optional input fields: `scope`, `scopeOwnerId`, `workspaceRoot`, `includeExpired`, `includeRevoked`, `includeSuggestions`.
- `op: trust.grant` (write) — create or update a scoped trust grant (`session`, `bot`, `workspace`, or `global`). Input fields: `scope`, `scopeOwnerId`, `target`, `effectCeiling`, optional `workspaceRoot`, `ttlMs`, `expiresAt`, `maxCalls`, `maxCostUsd`, `mcpTrustMode`, `annotationsHash`, `reason`.
- `op: trust.revoke` (destructive, approval-gated) — revoke a scoped trust grant by ID. Input fields: `grantId`, optional `reason`.
- `op: trust.check` — dry-run check whether a tool call would be allowed, denied, or paused under active trust grants. Input fields: `toolName`, optional `args`, `effect`, `sessionId`, `botId`, `workspaceRoot`, `mcpTrustMode`, `annotationsHash`.
