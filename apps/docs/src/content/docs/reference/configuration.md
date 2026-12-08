---
title: Configuration Reference
type: reference
description: 'Lookup of builder options, their defaults and environment variables, plus the declarative createAgent config'
topic: config-reference
related:
  - reference/builder-api
  - reference/cheatsheet
  - cookbook/builder-stacks
---

# Configuration Reference

This page is the **lookup for defaults**: what each option is called, what it defaults to and which environment variables apply, plus the declarative `createAgent(config)` form. For method signatures, option types and per-method behavior, see the [ReactiveAgentBuilder reference](/reference/builder-api/). For ready-made chains, see [Common builder stacks](/cookbook/builder-stacks/).

## Declarative config: `createAgent(config)`

The declarative front door takes a single `AgentConfig` object and returns the
same agent the fluent builder produces — `createAgent({ tools: { allowedTools } })`
≡ `.withTools({ allowedTools })` (same key, same result). Unknown or malformed
keys are rejected loudly with the path named.

```typescript
import { createAgent } from 'reactive-agents'

const agent = await createAgent({
  name: 'researcher',
  provider: 'anthropic',
  model: 'claude-opus-4-8',
  profile: 'balanced',
  tools: { allowedTools: ['web-search', 'file-write'] },
})
const result = await agent.run('Summarize the latest on X')
```

`profile` (`"lean" | "balanced" | "intelligent"`) sets a preset baseline applied
FIRST; explicit sibling keys override it.

### Complete `AgentConfig` field reference

Every key of `AgentConfig`, its type, and whether it is required. This table is
**generated** from `AgentConfigSchema` (the single source of truth) — see the
[Builder API](/reference/builder-api/) for the fluent method that sets each key.

<!-- BEGIN GENERATED: config-field-reference (via `bun run docs:gen:api` — DO NOT EDIT BY HAND) -->

| Config key | Type | Required | Description |
| --- | --- | --- | --- |
| `adaptiveHarness` | `boolean` | no |  |
| `agentId` | `string` | no |  |
| `agentTools` | `array` | no |  |
| `approvalPolicy.commands` | `array` | no |  |
| `approvalPolicy.mode` | `detach` \| `block` | no |  |
| `approvalPolicy.timeoutMs` | `number` | no |  |
| `approvalPolicy.tools` | `array` | no |  |
| `budget.costLimit` | `number` | no |  |
| `budget.strict` | `boolean` | no |  |
| `budget.tokenLimit` | `number` | no |  |
| `budget.warningRatio` | `number` | no |  |
| `calibration.community` | `boolean` | no |  |
| `calibration.learned` | `boolean` | no |  |
| `calibration.mode` | `auto` \| `skip` | **yes** |  |
| `channelRoutes` | `array` | no |  |
| `circuitBreaker` | `false` \| `object` | no |  |
| `costTracking.daily` | `number` | no |  |
| `costTracking.monthly` | `number` | no |  |
| `costTracking.perRequest` | `number` | no |  |
| `costTracking.perSession` | `number` | no |  |
| `debrief` | `boolean` | no |  |
| `documents` | `array` | no |  |
| `durableRuns.checkpointEvery` | `number` | no |  |
| `durableRuns.dir` | `string` | no |  |
| `durableRuns.retention.compactCheckpoints` | `boolean` | no |  |
| `durableRuns.retention.keepCompleted` | `number` | no |  |
| `durableRuns.retention.maxAgeDays` | `number` | no |  |
| `dynamicSubAgents.allowedModels` | `array` | no |  |
| `dynamicSubAgents.charter` | `boolean` | no |  |
| `dynamicSubAgents.maxIterations` | `number` | no |  |
| `dynamicSubAgents.maxRecursionDepth` | `number` | no |  |
| `dynamicSubAgents.model` | `string` | no |  |
| `dynamicSubAgents.tools.access` | `inherit` \| `read-only` | no |  |
| `dynamicSubAgents.tools.allow` | `array` | no |  |
| `dynamicSubAgents.tools.deny` | `array` | no |  |
| `execution.llmTimeoutMs` | `number` | no |  |
| `execution.maxIterations` | `number` | no |  |
| `execution.minIterations` | `number` | no |  |
| `execution.retryPolicy.backoffMs` | `number` | **yes** |  |
| `execution.retryPolicy.maxRetries` | `number` | **yes** |  |
| `execution.strictValidation` | `boolean` | no |  |
| `execution.timeoutMs` | `number` | no |  |
| `fabricationGuard` | `off` \| `warn` \| `block` | no |  |
| `fallbacks.providers` | `array` | no |  |
| `features.audit` | `boolean` | no |  |
| `features.costTracking` | `boolean` | no |  |
| `features.guardrails` | `boolean` | no |  |
| `features.healthCheck` | `boolean` | no |  |
| `features.killSwitch` | `boolean` | no |  |
| `features.memory` | `boolean` | no |  |
| `features.observability` | `boolean` | no |  |
| `features.prompts` | `boolean` | no |  |
| `features.reactiveIntelligence` | `boolean` | no |  |
| `features.reasoning` | `boolean` | no |  |
| `features.selfImprovement` | `boolean` | no |  |
| `features.streaming` | `boolean` | no |  |
| `features.tools` | `boolean` | no |  |
| `features.verification` | `boolean` | no |  |
| `gateway.accessControl.accessPolicy` | `allowlist` \| `blocklist` \| `open` | no |  |
| `gateway.accessControl.allowedSenders` | `array` | no |  |
| `gateway.accessControl.blockedSenders` | `array` | no |  |
| `gateway.accessControl.mode` | `chat` \| `task` | no |  |
| `gateway.accessControl.replyToUnknown` | `string` | no |  |
| `gateway.accessControl.sessionTtlDays` | `number` | no |  |
| `gateway.accessControl.unknownSenderAction` | `skip` \| `escalate` | no |  |
| `gateway.crons` | `array` | no |  |
| `gateway.heartbeat.instruction` | `string` | no |  |
| `gateway.heartbeat.intervalMs` | `number` | no |  |
| `gateway.heartbeat.maxConsecutiveSkips` | `number` | no |  |
| `gateway.heartbeat.policy` | `always` \| `adaptive` \| `conservative` | no |  |
| `gateway.ingress.channels` | `false` \| `string[]` | no |  |
| `gateway.persistMemoryAcrossRuns` | `boolean` | no |  |
| `gateway.policies.dailyTokenBudget` | `number` | no |  |
| `gateway.policies.heartbeatPolicy` | `always` \| `adaptive` \| `conservative` | no |  |
| `gateway.policies.maxActionsPerHour` | `number` | no |  |
| `gateway.policies.mergeWindowMs` | `number` | no |  |
| `gateway.policies.requireApprovalFor` | `array` | no |  |
| `gateway.port` | `number` | no |  |
| `gateway.queue.capacity` | `number` | no |  |
| `gateway.queue.overflow` | `drop-oldest` \| `drop-newest` | no |  |
| `gateway.timezone` | `string` | no |  |
| `gateway.webhooks` | `array` | no |  |
| `grounding.maxRetries` | `number` | no |  |
| `grounding.mode` | `block` \| `warn` | **yes** |  |
| `grounding.tolerance` | `number` | no |  |
| `guardrails.customBlocklist` | `array` | no |  |
| `guardrails.injection` | `boolean` | no |  |
| `guardrails.pii` | `boolean` | no |  |
| `guardrails.toxicity` | `boolean` | no |  |
| `horizonProfile` | `long` | no |  |
| `logging.filePath` | `string` | no |  |
| `logging.format` | `text` \| `json` | no |  |
| `logging.level` | `debug` \| `info` \| `warn` \| `error` | no |  |
| `logging.maxFiles` | `number` | no |  |
| `logging.maxFileSizeBytes` | `number` | no |  |
| `logging.output` | `console` \| `file` | no |  |
| `maxTokens` | `number` | no |  |
| `mcpServers` | `array` | no |  |
| `memory.capacity` | `number` | no |  |
| `memory.dbPath` | `string` | no |  |
| `memory.evictionPolicy` | `fifo` \| `lru` \| `importance` | no |  |
| `memory.experienceLearning` | `boolean` | no |  |
| `memory.importanceThreshold` | `number` | no |  |
| `memory.maxEntries` | `number` | no |  |
| `memory.memoryConsolidation` | `boolean` | no |  |
| `memory.retainDays` | `number` | no |  |
| `memory.tier` | `standard` \| `enhanced` | no |  |
| `metaTools` | `false` \| `object` | no |  |
| `model` | `string` | no |  |
| `modelRouting.minTier` | `haiku` \| `sonnet` \| `opus` | no |  |
| `modelRouting.tierModels.haiku` | `string` | no |  |
| `modelRouting.tierModels.opus` | `string` | no |  |
| `modelRouting.tierModels.sonnet` | `string` | no |  |
| `name` | `string` | **yes** |  |
| `numCtx` | `number` | no |  |
| `observability.audit` | `boolean` | no |  |
| `observability.checklist` | `boolean` | no |  |
| `observability.cortex` | `boolean` \| `object` | no |  |
| `observability.costs` | `boolean` \| `object` | no |  |
| `observability.file` | `string` | no |  |
| `observability.health` | `boolean` | no |  |
| `observability.live` | `boolean` | no |  |
| `observability.logging.filePath` | `string` | no |  |
| `observability.logging.format` | `text` \| `json` | no |  |
| `observability.logging.level` | `debug` \| `info` \| `warn` \| `error` | no |  |
| `observability.logging.maxFiles` | `number` | no |  |
| `observability.logging.maxFileSizeBytes` | `number` | no |  |
| `observability.logging.output` | `console` \| `file` | no |  |
| `observability.logModelIO` | `boolean` | no |  |
| `observability.telemetry` | `boolean` \| `object` | no |  |
| `observability.tracing` | `boolean` \| `object` | no |  |
| `observability.verbosity` | `minimal` \| `normal` \| `verbose` \| `debug` | no |  |
| `outputSchema` | `object` | no |  |
| `outputSchemaOptions.abstainBelow` | `number` | no |  |
| `outputSchemaOptions.mode` | `auto` \| `fast` \| `grounded` | no |  |
| `outputSchemaOptions.onParseFail` | `degrade` \| `throw` | no |  |
| `persona.background` | `string` | no |  |
| `persona.instructions` | `string` | no |  |
| `persona.name` | `string` | no |  |
| `persona.responseStyle` | `prose` \| `bullet-points` \| `structured` | no |  |
| `persona.role` | `string` | no |  |
| `persona.tone` | `string` | no |  |
| `persona.traits` | `array` | no |  |
| `pricingRegistry` | `object` | no |  |
| `profile` | `lean` \| `balanced` \| `intelligent` | no |  |
| `provider` | `anthropic` \| `openai` \| `ollama` \| `gemini` \| `litellm` \| `groq` \| `xai` \| `test` | **yes** |  |
| `rateLimiting.maxConcurrent` | `number` | no |  |
| `rateLimiting.requestsPerMinute` | `number` | no |  |
| `rateLimiting.tokensPerMinute` | `number` | no |  |
| `reactiveIntelligence.calibrationDbPath` | `string` | no |  |
| `reactiveIntelligence.controller.branching` | `boolean` | no |  |
| `reactiveIntelligence.controller.causalAttribution` | `boolean` | no |  |
| `reactiveIntelligence.controller.contextCompression` | `boolean` | no |  |
| `reactiveIntelligence.controller.earlyStop` | `boolean` | no |  |
| `reactiveIntelligence.controller.strategySwitch` | `boolean` | no |  |
| `reactiveIntelligence.enabled` | `boolean` | no |  |
| `reactiveIntelligence.entropy.enabled` | `boolean` | **yes** |  |
| `reactiveIntelligence.entropy.semanticEntropy` | `boolean` | no |  |
| `reactiveIntelligence.entropy.tokenEntropy` | `boolean` | no |  |
| `reactiveIntelligence.entropy.trajectoryTracking` | `boolean` | no |  |
| `reactiveIntelligence.learning.banditStrategySelection.armIds` | `array` | no |  |
| `reactiveIntelligence.learning.banditStrategySelection.enabled` | `boolean` | **yes** |  |
| `reactiveIntelligence.learning.skillDir` | `string` | no |  |
| `reactiveIntelligence.learning.skillSynthesis` | `boolean` | no |  |
| `reactiveIntelligence.models` | `object` | no |  |
| `reactiveIntelligence.notice` | `boolean` | no |  |
| `reactiveIntelligence.telemetry` | `boolean` \| `object` | no |  |
| `reasoning.adaptive.enabled` | `boolean` | no |  |
| `reasoning.adaptive.learning` | `boolean` | no |  |
| `reasoning.auditRationale` | `boolean` | no |  |
| `reasoning.defaultStrategy` | `reactive` \| `plan-execute-reflect` \| `tree-of-thought` \| `reflexion` \| `adaptive` \| `direct` \| `code-action` \| `blueprint` | no |  |
| `reasoning.enableStrategySwitching` | `boolean` | no |  |
| `reasoning.fallbackStrategy` | `string` | no |  |
| `reasoning.harness.actionGrounding` | `boolean` | no |  |
| `reasoning.harness.actOrAnswer` | `boolean` \| `"proactive"` \| `"auto"` \| `"adaptive"` | no |  |
| `reasoning.harness.assemblyDebug` | `boolean` | no |  |
| `reasoning.harness.auditRationale` | `boolean` | no |  |
| `reasoning.harness.autoTick` | `boolean` | no |  |
| `reasoning.harness.bookkeepingRefund` | `boolean` | no |  |
| `reasoning.harness.budgetAnswerTurn` | `boolean` | no |  |
| `reasoning.harness.compactCallConstraints` | `boolean` | no |  |
| `reasoning.harness.computeOffload` | `boolean` | no |  |
| `reasoning.harness.disabledGuards` | `array` | no |  |
| `reasoning.harness.finalTurnThinking` | `adaptive` \| `off` | no |  |
| `reasoning.harness.fullToolSchemaFill` | `false` \| `"adaptive"` | no |  |
| `reasoning.harness.inputCoverage` | `boolean` | no |  |
| `reasoning.harness.inputPrefetch` | `boolean` | no |  |
| `reasoning.harness.lazyDisclosure` | `boolean` | no |  |
| `reasoning.harness.leanFinalTurn` | `boolean` | no |  |
| `reasoning.harness.leanThinking` | `boolean` | no |  |
| `reasoning.harness.llmRecoveryBudget` | `number` | no |  |
| `reasoning.harness.numCtxPolicy` | `fixed` \| `demand` | no |  |
| `reasoning.harness.parallelToolHint` | `boolean` \| `"always"` | no |  |
| `reasoning.harness.planBudget` | `boolean` | no |  |
| `reasoning.harness.planRecon` | `boolean` | no |  |
| `reasoning.harness.planToolCatalog` | `boolean` | no |  |
| `reasoning.harness.promptDumpPathPrefix` | `string` | no |  |
| `reasoning.harness.recallFromStart` | `boolean` | no |  |
| `reasoning.harness.recencyBudgetChars` | `number` | no |  |
| `reasoning.harness.repetitionBackstop.iterationFraction` | `number` | no |  |
| `reasoning.harness.repetitionBackstop.maxCalls` | `number` | no |  |
| `reasoning.harness.stableToolList` | `boolean` | no |  |
| `reasoning.harness.toolDiscovery` | `boolean` | no |  |
| `reasoning.harness.toolIndex` | `boolean` | no |  |
| `reasoning.harness.toolIndexMaxEntries` | `number` | no |  |
| `reasoning.harness.toolResultBudgetChars` | `number` | no |  |
| `reasoning.harness.toolSchemaBudget` | `number` | no |  |
| `reasoning.harness.treeOfThoughtExploreBudgetMs` | `number` | no |  |
| `reasoning.harness.verboseRules` | `boolean` | no |  |
| `reasoning.harness.verifyCommand` | `string` | no |  |
| `reasoning.harness.wrapUpReserve` | `boolean` | no |  |
| `reasoning.harness.writeCoverage` | `boolean` | no |  |
| `reasoning.maxIterations` | `number` | no |  |
| `reasoning.maxStrategySwitches` | `number` | no |  |
| `reasoning.observationSummary` | `boolean` \| `"auto"` | no |  |
| `reasoning.parallelToolCalls` | `boolean` | no |  |
| `reasoning.strategies.planExecute.maxRefinements` | `number` | **yes** | a positive number |
| `reasoning.strategies.planExecute.planMode` | `linear` \| `dag` | no |  |
| `reasoning.strategies.planExecute.reflectionDepth` | `shallow` \| `deep` | **yes** |  |
| `reasoning.strategies.planExecute.stepKernelMaxIterations` | `number` | no | a positive number |
| `reasoning.strategies.planExecute.stepRetries` | `number` | no | an integer |
| `reasoning.strategies.planExecute.synthesis` | `auto` \| `fast` \| `deep` \| `custom` \| `off` | no |  |
| `reasoning.strategies.planExecute.synthesisModel` | `string` | no |  |
| `reasoning.strategies.planExecute.synthesisProvider` | `string` | no |  |
| `reasoning.strategies.planExecute.synthesisTemperature` | `number` | no |  |
| `reasoning.strategies.reactive.maxIterations` | `number` | **yes** | a positive number |
| `reasoning.strategies.reactive.maxIterationsExplicit` | `boolean` | no |  |
| `reasoning.strategies.reactive.nextMovesPlanning.allowParallelBatching` | `boolean` | no |  |
| `reasoning.strategies.reactive.nextMovesPlanning.enabled` | `boolean` | **yes** |  |
| `reasoning.strategies.reactive.nextMovesPlanning.maxBatchSize` | `number` | no | a positive number |
| `reasoning.strategies.reactive.synthesis` | `auto` \| `fast` \| `deep` \| `custom` \| `off` | no |  |
| `reasoning.strategies.reactive.synthesisModel` | `string` | no |  |
| `reasoning.strategies.reactive.synthesisProvider` | `string` | no |  |
| `reasoning.strategies.reactive.synthesisTemperature` | `number` | no |  |
| `reasoning.strategies.reactive.temperature` | `number` | **yes** |  |
| `reasoning.strategies.reactive.toolElaboration.enabled` | `boolean` | **yes** |  |
| `reasoning.strategies.reactive.toolElaboration.maxHintsPerTool` | `number` | no | a positive number |
| `reasoning.strategies.reflexion.kernelMaxIterations` | `number` | no | a positive number |
| `reasoning.strategies.reflexion.maxRetries` | `number` | **yes** | a positive number |
| `reasoning.strategies.reflexion.selfCritiqueDepth` | `shallow` \| `deep` | **yes** |  |
| `reasoning.strategies.reflexion.synthesis` | `auto` \| `fast` \| `deep` \| `custom` \| `off` | no |  |
| `reasoning.strategies.reflexion.synthesisModel` | `string` | no |  |
| `reasoning.strategies.reflexion.synthesisProvider` | `string` | no |  |
| `reasoning.strategies.reflexion.synthesisTemperature` | `number` | no |  |
| `reasoning.strategies.treeOfThought.breadth` | `number` | **yes** | a positive number |
| `reasoning.strategies.treeOfThought.depth` | `number` | **yes** | a positive number |
| `reasoning.strategies.treeOfThought.maxCost` | `number` | no |  |
| `reasoning.strategies.treeOfThought.pruningThreshold` | `number` | **yes** |  |
| `reasoning.strategies.treeOfThought.skipBfsForTrivial` | `boolean` | no |  |
| `reasoning.strategies.treeOfThought.synthesis` | `auto` \| `fast` \| `deep` \| `custom` \| `off` | no |  |
| `reasoning.strategies.treeOfThought.synthesisModel` | `string` | no |  |
| `reasoning.strategies.treeOfThought.synthesisProvider` | `string` | no |  |
| `reasoning.strategies.treeOfThought.synthesisTemperature` | `number` | no |  |
| `reasoning.synthesis` | `auto` \| `fast` \| `deep` \| `custom` \| `off` | no |  |
| `reasoning.synthesisModel` | `string` | no |  |
| `reasoning.synthesisProvider` | `string` | no |  |
| `reasoning.synthesisTemperature` | `number` | no |  |
| `requiredTools.adaptive` | `boolean` | no |  |
| `requiredTools.maxRetries` | `number` | no |  |
| `requiredTools.tools` | `array` | no |  |
| `skillPersistence` | `boolean` | no |  |
| `skills.activate` | `array` | no |  |
| `skills.global` | `boolean` | no |  |
| `skills.paths` | `array` | no |  |
| `skills.workspace` | `boolean` | no |  |
| `stallPolicy.escalateNudgeContent` | `boolean` | no |  |
| `stallPolicy.ignoredNudgeTolerance` | `number` | no |  |
| `stallPolicy.stallThreshold` | `number` | no |  |
| `systemPrompt` | `string` | no |  |
| `taskContext` | `object` | no |  |
| `temperature` | `number` | no |  |
| `thinking` | `boolean` \| `object` | no |  |
| `tools.adaptive` | `boolean` | no |  |
| `tools.additionalRoots` | `array` | no |  |
| `tools.allowedTools` | `array` | no |  |
| `tools.builtins` | `boolean` \| `string` \| `string[]` | no |  |
| `tools.disclosure` | `auto` \| `all` \| `discover` \| `index` | no |  |
| `tools.focusedTools` | `array` | no |  |
| `tools.maxCallsPerTool` | `object` | no |  |
| `tools.riskLevels` | `object` | no |  |
| `tools.schemaBudget` | `number` | no |  |
| `tools.terminal` | `boolean` \| `object` | no |  |
| `tools.webSearch.providers` | `array` | no |  |
| `tools.workspace` | `string` | no |  |
| `tools.workspaceContext` | `boolean` | no |  |
| `userInteraction` | `boolean` \| `object` | no |  |
| `verification.factDecomposition` | `boolean` | no |  |
| `verification.hallucinationDetection` | `boolean` | no |  |
| `verification.hallucinationThreshold` | `number` | no |  |
| `verification.multiSource` | `boolean` | no |  |
| `verification.nli` | `boolean` | no |  |
| `verification.onReject` | `block` \| `annotate` \| `proceed` | no |  |
| `verification.passThreshold` | `number` | no |  |
| `verification.riskThreshold` | `number` | no |  |
| `verification.selfConsistency` | `boolean` | no |  |
| `verification.semanticEntropy` | `boolean` | no |  |
| `verification.useLLMTier` | `boolean` | no |  |
| `verificationStep.mode` | `reflect` | no |  |
| `verificationStep.prompt` | `string` | no |  |

<!-- END GENERATED: config-field-reference -->

## Builder Methods

### Core

| Method | Default | Description |
|--------|---------|-------------|
| `.withName(name)` | `"agent"` | Agent identifier used in logs and metrics |
| `.withProvider(provider)` | `"test"` | LLM provider: `"anthropic"` \| `"openai"` \| `"gemini"` \| `"groq"` \| `"xai"` \| `"ollama"` \| `"litellm"` \| `"test"` |
| `.withModel(model)` / `.withModel(model, params)` | Provider default | Model string, `ModelParams` (`model`, `thinking?`, `temperature?`, `maxTokens?`, `numCtx?`), or a model string plus the other params, e.g. `.withModel("qwen3:14b", { numCtx: 32768 })`. Unknown keys throw `ModelOptionError`. `numCtx` pins the exact provider context window (Ollama `num_ctx`); also a top-level `AgentConfig` field |
| `.withSystemPrompt(prompt)` | none | Custom system prompt prepended to all LLM calls |
| `.withPersona(persona)` | none | Structured persona: `{ name?, role?, background?, instructions?, tone?, traits?, responseStyle? }`. `traits` is a string array rendered as `Traits: a, b`; `responseStyle` is `"prose"` \| `"bullet-points"` \| `"structured"`. Other values throw `PersonaOptionError` |
| `.withEnvironment(context)` | none | Extra `Record<string, string>` merged into system prompt (beyond built-in date/tz/platform) |
| `.withMaxIterations(n)` | `10` | Maximum reasoning loop iterations before stopping |
| `.withTimeout(ms)` | none | Per-execution timeout in milliseconds |
| `.withStrictValidation()` | off | Missing API keys / mismatches become build errors |
| `.withRetryPolicy({ maxRetries, backoffMs })` | `maxRetries: 0` | Transient LLM retries |
| `.withErrorHandler(fn)` | none | Observe-only callback when `run()` fails |

From 0.20.1 a `.withProvider()` name outside this list makes `build()` reject with `BuildValidationError` in every validation mode; the failure names the value, the nearest valid name and the valid providers. See [Troubleshooting](/guides/troubleshooting/#unknown-provider-name).

### Reasoning

| Method | Default | Description |
|--------|---------|-------------|
| `.withReasoning(options?)` | disabled | Strategies, Intelligent Context Synthesis (`synthesis`, `synthesisModel`, …), strategy switching, `adaptive`, per-strategy bundles (may include e.g. `kernelMaxIterations` on `reflexion`). See [Reasoning](/guides/reasoning/) and [Builder API](/reference/builder-api/) |

### Tools & context

<div class="api-entries">

#### `.withTools(options?)`

*Default:* disabled

`{ tools?` (custom defs + **Effect** handlers), `resultCompression?`, `allowedTools?`, `adaptive?` }

#### `.withDocuments(docs, { store? })`

*Default:* none

`DocumentSpec[]` ingested at build into the agent's own store; retrieval via the unified `find` meta-tool. `store` (from `createDocumentStore()`) shares one store across agents

#### `.withRequiredTools(config)`

*Default:* none

`{ tools?, adaptive?, maxRetries? }`

#### `.withMCP(config | catalogName)`

*Default:* none

Hand-written config: `{ name, transport, command?, args?, endpoint?, headers?, env?, cwd?, auth?, tokenStore? }`. `auth` runs OAuth 2.1 for `streamable-http`/`sse` servers (startup error on `stdio`); default `tokenStore` is a permissioned file store under `~/.reactive-agents/mcp-auth`. `interactive` inside `auth` defaults to `false`. See [Builder API](/reference/builder-api/) transport table and the [MCP OAuth guide](/guides/tools/mcp-oauth/). One-time interactive login: `rax mcp login <name>`. **Or** a catalog `string`/`string[]`/`(name, { registry?, env?, volumes?, requireApproval? })` — resolved via a pluggable `MCPRegistry` at `.build()` time (Docker Hub's `mcp/*` namespace is the first registry; `requireApproval` defaults `true`, gated by a local digest-keyed approval store). See the [Tools guide's Docker Hub MCP catalog section](/guides/tools/mcp-tools/#registry-resolved-servers-docker-hub-with-more-registries-planned).

#### `.withMetaTools(config?)`

*Default:* on with tools

Conductor suite; pass `false` to disable defaults

</div>

### LLM resilience & pricing

| Method | Default | Description |
|--------|---------|-------------|
| `.withCircuitBreaker(config?)` | off until set | Provider circuit breaker (`failureThreshold`, `cooldownMs`, …) |
| `.withRateLimiting(config?)` | off until set | RPM / TPM / concurrency limits |
| `.withModelPricing(registry)` | none (bundled PriceBook snapshot) | Your $/1M rates per model: `{ input, output, cacheRead?, cacheWrite5m?, cacheWrite1h? }`; always wins. Declarative key `pricingRegistry` |
| `.withDynamicPricing(provider)` | none | Fetch price rows at build; never overrides `withModelPricing`; a failed fetch warns and falls back to the bundled snapshot unless `withStrictValidation()` |
| `.withFallbacks(config)` | none | Ordered provider cascade — `{ providers }`; falls back to the next provider on any error |

### Memory

| Method | Default | Description |
|--------|---------|-------------|
| `.withMemory(options?)` | disabled | Enable memory. No args = standard tier. Options: `{ tier: "standard" \| "enhanced" }` |
| `.withMemoryConsolidation(config?)` | disabled | Background memory intelligence: `{ threshold?, decayFactor?, pruneThreshold? }` |
| `.withExperienceLearning()` | disabled | Cross-agent tool-use pattern learning |
| `.withDebrief(enabled?)` | follows `.withMemory()` | Synthesize and store a post-run debrief. `.withDebrief()` turns it on with memory off (only the debrief table is opened); `.withDebrief(false)` turns it off with memory on. Config key `debrief` |

### Safety & control

| Method | Default | Description |
|--------|---------|-------------|
| `.withGuardrails(options?)` | disabled | Toggles: `{ injection?, pii?, toxicity? }` (default **true** each when enabled), plus `customBlocklist?` |
| `.withVerification(options?)` | disabled | Strategy toggles + thresholds (`passThreshold`, `hallucinationDetection`, …) |
| `.withKillSwitch()` | disabled | Pause / resume / stop / terminate |
| `.withBehavioralContracts(contract)` | none | Behavioral contract passed to guardrails layer |

### Cost & context

| Method | Default | Description |
|--------|---------|-------------|
| `.withCostTracking(options?)` | disabled | Budget enforcement (USD): `{ perRequest?, perSession?, daily?, monthly? }` |
| `.withContextProfile(profile)` | auto-detected | Model-adaptive context budgets / compaction — see [Context engineering](/guides/context-engineering/) |

### Observability & streaming

| Method | Default | Description |
|--------|---------|-------------|
| `.withObservability(options?)` | disabled | `{ verbosity?, live?, file?` (JSONL), `logPrefix?, logModelIO?, telemetry?, tracing? }` — `telemetry: true \| TelemetryConfig` is the entry point for run telemetry (privacy modes, default `{ mode: "isolated" }`) |
| `.withStreaming(options?)` | `"tokens"` | Default `agent.runStream()` density: `{ density?: "tokens" \| "full" }` |
| `.withLogging(config)` | none | Structured logs: level, format, `output` (console / file / stream), rotation |
| `.withAudit()` | disabled | Compliance audit logging |
| `.withEvents()` | — | Wire EventBus for `agent.subscribe()` |

### Metacognition & control

| Method | Default | Description |
|--------|---------|-------------|
| `.withSelfImprovement()` | disabled | Cross-task strategy outcome learning |
| `.withReactiveIntelligence(false)` | on | Pass `false` to disable the entropy/controller stack. Anonymous run telemetry is off by default; opt in with `{ telemetry: true }` or `REACTIVE_AGENTS_TELEMETRY=1` (see [Telemetry](/telemetry/)) |
| `.withReactiveIntelligence(options?)` | defaults | Entropy, controller, hooks — see [Reactive Intelligence](/features/reactive-intelligence/) |
| `.withHealthCheck()` | disabled | Exposes `agent.health()` |

### Sub-agents & A2A

| Method | Default | Description |
|--------|---------|-------------|
| `.withA2A(options?)` | `{ port: 3000 }` | Configures A2A server defaults (`port`, `basePath`); call `agent.serveA2A()` to serve |
| `.withAgentTool(name, config)` | none | Register a static sub-agent as a tool. Optional `agent.parameters` (a `ToolParameter` array, or a JSON Schema object that is saved in `AgentConfig` as `agentTools[].agent.parameters`) lets the parent LLM pass structured per-invocation arguments (e.g. `repo`, `prNumber`) alongside the free-form `input`. A JSON Schema is checked on every call; a violation fails the call with `SubAgentInputError`. |
| `.withDynamicSubAgents(options?)` | disabled | Allow LLM to spawn sub-agents at runtime. Options: `maxIterations`, `maxRecursionDepth`, `model`, `allowedModels`, `tools: { allow, deny, access }`, `charter` (default `true`; `false` gives children the bare sub-agent directive, no delegate charter). See [Sub-agents](/guides/sub-agents/) |
| `.withRemoteAgent(name, url)` | none | Connect to a remote agent via A2A protocol |

### Gateway

| Method | Default | Description |
|--------|---------|-------------|
| `.withGateway(options?)` | disabled | Persistent autonomous harness: `{ heartbeat?, crons?, webhooks?, policies?, accessControl? }` |

### Build, test & serialization

| Method | Default | Description |
|--------|---------|-------------|
| `.withTestScenario(turns)` | none | Deterministic **test** provider. `TestTurn[]` from `@reactive-agents/llm-provider`; forces `provider: "test"`. |
| `.withLayers(layers)` | none | Merge custom Effect `Layer`s into the runtime |
| `.withSkills(config?)` | disabled | Living skills, discovered per run: `{ paths?, activate?, global?, workspace? }`. No args = workspace dirs only; [choose which directories load](/guides/agent-skills/#choose-which-skill-directories-load) |
| `.toConfig()` / `ReactiveAgents.fromConfig()` / `fromJSON()` | — | **Agent as Data** — round-trip via `agentConfigToJSON` / `agentConfigFromJSON` (`reactive-agents` or `@reactive-agents/runtime`). MCP secrets read `[redacted:NAME]` in `toConfig()`; supply them again to build (see [Builder API](/reference/builder-api/#agent-as-data-toconfig--serialization)) |
| `agentConfigToSource(config, options?)` | — | **Config as code** — print the `ReactiveAgents.create()…build()` TypeScript for a config; secrets print as `process.env.X` (see [Builder API](/reference/builder-api/#config-as-code-agentconfigtosource)) |
| `agentConfigToAgentSpec(config, options?)` / `loadAgentFile(path)` | — | **Portable agent file** — save a config as an Open Agent Spec JSON document and load it back; secrets are never written (see [Portable Agent File](/reference/agent-file/)) |
| `agentFn` / `pipe` / `parallel` / `race` | — | Promise-based multi-agent composition (see [Builder API](/reference/builder-api/)) |
| `agent.registerTool()` / `unregisterTool()` / `ingest()` | — | Runtime tool + RAG ingestion on built agents |

## Environment Variables

| Variable | Required For | Default | Description |
|----------|-------------|---------|-------------|
| `ANTHROPIC_API_KEY` | Anthropic provider | — | Anthropic API key |
| `OPENAI_API_KEY` | OpenAI/LiteLLM provider | — | OpenAI API key |
| `GOOGLE_API_KEY` | Gemini provider | — | Google AI API key |
| `GROQ_API_KEY` | Groq provider | — | Groq API key |
| `XAI_API_KEY` | xAI provider | — | xAI API key |
| `TAVILY_API_KEY` | Web search tool (primary) | — | Tavily search API key |
| `BRAVE_SEARCH_API_KEY` | Web search tool (secondary) | — | Brave Search API key (`X-Subscription-Token`); alias: `BRAVE_API_KEY` |
| `SERPER_API_KEY` | Web search tool (third) | — | Serper (Google) search API key |
| `KEENABLE_API_KEY` | Web search tool (fourth) | — | Keenable search API key. Contributed by @KGKallasmaa; tried after the three above and before DuckDuckGo |
| `EMBEDDING_PROVIDER` | Enhanced memory tier | `"openai"` | Embedding provider |
| `EMBEDDING_MODEL` | Enhanced memory tier | `"text-embedding-3-small"` | Embedding model name |
| `LLM_DEFAULT_MODEL` | All providers | Provider default | Override default model |
| `LLM_DEFAULT_TEMPERATURE` | All providers | `0.7` | Default sampling temperature |
| `LLM_MAX_RETRIES` | All providers | `3` | LLM request retry attempts |
| `LLM_TIMEOUT_MS` | All providers | `30000` | LLM request timeout in milliseconds |
| `REACTIVE_AGENTS_RUNS_DIR` | Durable runs | `~/.reactive-agents` | Base directory for durable run stores (`<base>/<agentId>/runs.db`); replaces `~/.reactive-agents`. An explicit `.withDurableRuns({ dir })` still wins, as does an explicit `home` argument to `defaultDurableRunsDir`. Use it to isolate stores in tests and hosts |

## Hardcoded Defaults

These values have sensible defaults but are not currently configurable via the builder:

| Value | Default | Where | Notes |
|-------|---------|-------|-------|
| Max sub-agent iterations | 4 | `packages/tools/src/` | Sub-agents capped at 4 iterations |
| Max recursion depth | 3 | `packages/tools/src/` | Nested sub-agent limit |
| Parent context forwarding | 2000 chars | `packages/tools/src/` | Max parent context sent to sub-agents |
| Memory decay half-life | 7 days | `packages/memory/src/` | Episodic memory decay rate |
| Compaction trigger | 6 iterations | `packages/reasoning/src/` | Steps before context compaction (local tier) |
