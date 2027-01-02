---
name: cortex
description: Inspect and manage Cortex bots, triggers, runs, inbox gates, fleet teams, workers, memory, MCP servers, skills, Lab agents, evals, and settings via the cortex tool.
---

# Cortex Control Plane

Call `cortex` with `op` (`noun.verb`) and optional `input`. Call `*.list` or `*.get` before updating, deleting, or resolving IDs. Never invent shell commands unless `shell-execute` is available.

## Offer Cards (offer: true / --offer)

Prefer interactive creation cards (`offer: true` on `cortex`, or `--offer` on `rax cortex`) when proposing changes so the user reviews with 1-click Create/Dismiss before state mutates (works under `read-only` too).
Offerable ops: `autonomic.create`, `autonomic.update`, `reflex.create`, `reflex.update`, `reflex.toggle`, `worker.spawn`, `team.update`, `mcp.toggle`, `skills.setMode`, `lab.save`, `eval.run`, `settings.update`, `settings.setBudget`, `runs.start`.

## Status and Runs

- `status.get` — server health and counts.
- `runs.list` — list recent runs. Opt: `limit`, `status`.
- `runs.get` — inspect run, events, and diagnosis. Req: `runId`; opt: `eventLimit`.
- `runs.assess` — failure cause assessment. Opt: `runId`, `limit`.
- `runs.start` (write, offerable) — start run. Req: `prompt`; opt: `provider`, `model`, `strategy`, `maxIterations`, `agentName`, `workspace`.
- `runs.stop` (write) — stop active run. Req: `runId`.
- `runs.delete` (destructive) — delete run. Req: `runId`.

## Autonomics (Bots) and Reflexes (Triggers)

Aliases: Autonomic = Bot; Reflex = Trigger/Automation.
For `autonomic.create` (prefer `offer: true`), write a complete `soul` (mission, rules, autonomy boundaries, verification/output format), pick `toolPosture` (`read-only`, `require-approval`, `edits-only`, `auto`, `answer-for-me`), `provider`, and `model`, and pair with `reflex.create` when automation is requested.
For `reflex.create` (prefer `offer: true`): use `recipeId` shorthand (`github-pr-poll`, `github-ci-failure`, `github-etag-poll`, `linear-delta-poll`, `notion-delta-poll`, `notion-webhook`, `rss-changelog-poll`, `slack-socket`, `local-fs-watch`) or compose `kind` + matching `config`:
- `kind: "schedule"` (never `"cron"`): `config.cron` (5-field) or positive `config.intervalSeconds`.
- `event`: `config.eventName` or `config.correlate`.
- `webhook`: opt `config.webhookPath`, `config.webhook.secretRef`, `eventTypeHeader`, `eventTypePath`.
- `delta_poll` (`http_poll`): `config.deltaPoll.url` (opt `authSecretRef`, `etagHeader`, `itemsPath`, `intervalSec`).
- `mcp_poll`: `config.mcpPoll.serverId`, `config.mcpPoll.toolName`.
- `local_watch` (`file_watch`): `config.localWatch.paths`.
- `socket`: `config.socket.connectUrl` or `handshakeUrl`.
- `condition` (`metric`): `config.conditionMetric`, numeric `config.conditionThreshold`.
Zero-token primitives: `matchers` (`logic`, conditions, `groups`), `config.correlate` (`mode`, `events`, `windowSeconds`, `joinKeyPath`), `flowControl` (`cooldownSeconds`, `debounceSeconds`, `dedupeKeyTemplate`, `rateLimitPerHour`, `precheckCommand`), `config.emit` (`eventName`, `payloadMap`, `stopAfterEmit`).

- `autonomic.list` — list bots.
- `autonomic.get` — inspect bot and audit log. Req: `botId`; opt: `auditLimit`.
- `autonomic.create` (write, offerable) — create bot. Req: `id`, `name`, `soul`; opt: `description`, `systemPrompt`, `prompt`, `provider`, `model`, `toolPosture`, `enabled`, `maxIterations`.
- `autonomic.update` (write, offerable) — update bot. Req: `botId`, `patch`.
- `autonomic.delete` (destructive) — delete bot. Req: `botId`.
- `autonomic.scaffold` (write, offerable) — scaffold 7-standard bot + reflex from `blueprintId` (`ci-failure-responder`, `pr-review-triage`, `connector-delta-watcher`, `scheduled-digest-monitor`, `webhook-incident-router`). Opt: `overrides`, `reuseExistingBot`, `dryRun`.
- `autonomic.validate` — validate bot against 7 standards. Req: `botId`.
- `reflex.list` — list triggers and event catalog. Opt: `autonomicId`.
- `reflex.get` — inspect trigger. Req: `triggerId`.
- `reflex.firings` — recent firings. Opt: `autonomicId`, `triggerId`, `limit`.
- `reflex.simulate` — 0-token dry-run. Opt: `triggerId`, `draft`, `sampleEvent`, `includeRecentStimuli`.
- `reflex.create` (write, offerable) — create trigger. Req: `autonomicId`, `kind`, `config`; opt: `name`, `recipeId`, `matchers`, `flowControl`, `promptTemplate`, `enabled`.
- `reflex.update` (write, offerable) — update trigger. Req: `triggerId`, `patch`.
- `reflex.toggle` (write, offerable) — toggle trigger. Req: `triggerId`, `enabled`.
- `reflex.delete` (destructive) — delete trigger. Req: `triggerId`.

## Inbox, Teams, Peers, and Workers

- `inbox.list` — list work items, gates, waits, stimuli. Opt: `agentId`, `status`, `gateStatus`, `outcome`, `limit`.
- `inbox.get` — inspect work item. Req: `workItemId`.
- `inbox.answer` (write) — answer gate. Req: `gateId`; opt: `decision` (`approved`/`denied`), `answer`, `note`.
- `team.list` — list fleet bots.
- `team.get` — inspect bot role, pattern, peers. Req: `botId`.
- `team.update` (write, offerable) — update role (`specialist`/`orchestrator`), `pattern` (`router`, `fanout-synthesis`, `maker-checker`), `maxParallelLegs`, `peers`. Req: `botId`.
- `team.delegate` (write) — delegate task to peer bots (child posture never exceeds parent). Req: `botId`, `task`; opt: `pattern`, `maxParallelLegs` (1-8), `peerAssignments` (`peerBotId`, opt `objective`, `verb`, `maxCostUsd`, `maxTokens`, `maxIterations`, `toolPosture`).
- `peer.send` (write) — message peer Home Chat. Req: `toBotId`, `kind` (`question`/`handoff`/`status`), `message`, `fromBotId` (see below); opt: `awaitReply`, `timeoutMs`. Returns `messageId`.
- `peer.reply` (write) — reply once to `messageId`. Req: `messageId`, `message`, `fromBotId` (see below).
- `fromBotId`: optional for a Bot (its Home Chat, worker chats, autonomous runs and their run token). It defaults to that Bot, and no other Bot ID is accepted. Required elsewhere.
- `worker.list` — list workers. Req: `parentBotId`.
- `worker.spawn` (write, offerable) — spawn worker. Req: `parentBotId`, `name`; opt: `slug`, `provider`, `model`, `toolPosture`, `budgetCapUsd`, `systemPrompt`, `wakeParentOnDone`.
- `worker.message` (write) — message worker. Req: `parentBotId`, `workerId`, `message`.
- `worker.stop` (write) — stop worker. Req: `parentBotId`, `workerId`.
- `worker.clear` (destructive) — clear completed workers. Req: `parentBotId`.

## Memory, MCP, Skills, Lab, Evals, Settings, Trust

- `memory.graph` — semantic memory graph. Req: `agentId`; opt: `limit`.
- `memory.pin` (write) — pin/unpin memory. Req: `agentId`, `entryId`, `pinned`.
- `memory.tidy` (write) — Tier-0 memory tidy. Req: `agentId`; opt: `dryRun`.
- `mcp.list` — list MCP servers and tool counts.
- `mcp.test` — test MCP server connectivity. Req: `name`.
- `mcp.toggle` (write, offerable) — enable/disable MCP server. Req: `name`, `enabled`.
- `mcp.delete` (destructive) — delete MCP server. Req: `name`.
- `skills.list` — list skills. Opt: `root`.
- `skills.setMode` (write, offerable) — set skill mode (`auto`, `suggest`, `locked`). Req: `agentId`, `skillName`, `mode`.
- `skills.delete` (destructive) — delete library skill. Req: `id`.
- `lab.list` — list saved Lab/Gateway agents.
- `lab.save` (write, offerable) — save Lab agent. Req: `name`; opt: `id`, `description`, `config`.
- `lab.delete` (destructive) — delete Lab agent. Req: `agentId`.
- `eval.list` — list eval sets and cases. Opt: `setId`.
- `eval.gate` — run regression gate. Req: `setId`.
- `eval.run` (write, offerable) — run eval case. Req: `caseId`; opt: `provider`, `model`, `strategy`, `maxIterations`.
- `settings.get` — read preferences, Ollama status, masked keys.
- `settings.calibration` — local model calibration profile. Req: `modelId`.
- `settings.update` (write, offerable) — update preferences. Req: `patch`.
- `settings.setBudget` (write, offerable) — set budget limit. Req: `scope`, `period`, `limitUsd`; opt: `budgetId`, `target`, `enabled`.
- `trust.list` — list trust grants and suggestions. Opt: `scope`, `scopeOwnerId`, `workspaceRoot`, `includeExpired`, `includeRevoked`, `includeSuggestions`.
- `trust.grant` (write) — upsert trust grant (`session`, `bot`, `workspace`, `global`). Req: `scope`, `scopeOwnerId`, `target`, `effectCeiling`; opt: `workspaceRoot`, `ttlMs`, `expiresAt`, `maxCalls`, `maxCostUsd`, `mcpTrustMode`, `annotationsHash`, `reason`.
- `trust.revoke` (destructive) — revoke grant. Req: `grantId`; opt: `reason`.
- `trust.check` — dry-run grant check. Req: `toolName`; opt: `args`, `effect`, `sessionId`, `botId`, `workspaceRoot`, `mcpTrustMode`, `annotationsHash`.
- `trust.workspaceCheck` — check workspace trust and `.rax/mcp.json` servers. Req: `path`; opt: `sessionId`.
- `trust.workspaceGrant` (write) — trust workspace (session-only for home folder). Req: `path`; opt: `sessionId`, `sessionOnly`, `reason`.
- `trust.workspaceList` — list trusted workspaces. Opt: `includeExpired`, `includeRevoked`.
- `trust.workspaceRevoke` (write) — revoke workspace trust by path or grant ID. Req: `pathOrId`; opt: `reason`.
