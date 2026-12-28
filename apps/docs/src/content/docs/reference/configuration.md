---
title: Configuration Reference
type: reference
description: 'Lookup of builder options, their defaults and environment variables, plus the declarative createAgent config'
topic: config-reference
related:
  - reference/builder-defaults
  - reference/builder-api
  - reference/cheatsheet
  - cookbook/builder-stacks
---

# Configuration Reference

This page is the **lookup for defaults**: the declarative `createAgent(config)` form, its field list and the environment variables. Builder method defaults are on [Builder Method Defaults](/reference/builder-defaults/). For method signatures, option types and per-method behavior, see the [ReactiveAgentBuilder reference](/reference/builder-api/). For ready-made chains, see [Common builder stacks](/cookbook/builder-stacks/).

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
| `cacheSystemPrompt` | `boolean` | no |  |
| `cacheTtl` | `5m` \| `1h` | no |  |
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
| `dynamicSubAgents.timeoutMs` | `number` | no |  |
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
| `fallbacks.chain` | `array` | no |  |
| `fallbacks.failoverOnAllErrors` | `boolean` | no |  |
| `fallbacks.failoverOnAuth` | `boolean` | no |  |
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
| `provider` | `anthropic` \| `openai` \| `ollama` \| `gemini` \| `litellm` \| `groq` \| `xai` \| `ai-sdk` \| `bedrock` \| `test` | **yes** |  |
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
| `reasoning.harness.observationMasking.batchStride` | `number` | no |  |
| `reasoning.harness.observationMasking.cadence` | `immediate` \| `batched` | no |  |
| `reasoning.harness.observationMasking.enabled` | `boolean` | **yes** |  |
| `reasoning.harness.observationMasking.keepRecentToolResults` | `number` | no |  |
| `reasoning.harness.observationMasking.minCharsToMask` | `number` | no |  |
| `reasoning.harness.observationMasking.minPromptTokensToMask` | `number` | no |  |
| `reasoning.harness.observationMasking.spillover.enabled` | `boolean` | **yes** |  |
| `reasoning.harness.observationMasking.spillover.minChars` | `number` | no |  |
| `reasoning.harness.observationMasking.spillover.previewChars` | `number` | no |  |
| `reasoning.harness.parallelToolHint` | `boolean` \| `"always"` | no |  |
| `reasoning.harness.planBudget` | `boolean` | no |  |
| `reasoning.harness.planRecon` | `boolean` | no |  |
| `reasoning.harness.planToolCatalog` | `boolean` | no |  |
| `reasoning.harness.promptDumpPathPrefix` | `string` | no |  |
| `reasoning.harness.recallFromStart` | `boolean` | no |  |
| `reasoning.harness.recencyBudgetChars` | `number` | no |  |
| `reasoning.harness.repetitionBackstop.iterationFraction` | `number` | no |  |
| `reasoning.harness.repetitionBackstop.maxCalls` | `number` | no |  |
| `reasoning.harness.resourceMeter` | `boolean` | no |  |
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
| `reasoning.modelEscalation.emptyArgsTurns` | `number` | no |  |
| `reasoning.modelEscalation.entropyThreshold` | `number` | no |  |
| `reasoning.modelEscalation.maxEscalations` | `number` | no |  |
| `reasoning.modelEscalation.model` | `string` | **yes** |  |
| `reasoning.modelEscalation.stallIterations` | `number` | no |  |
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

Defaults for every builder method, grouped by area, are on [Builder Method Defaults](/reference/builder-defaults/).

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
| `REACTIVE_AGENTS_RUNS_DIR` | Durable runs | `~/.reactive-agents` | Base directory for durable run stores (`<base>/<agentId>/runs.db`); replaces `~/.reactive-agents`. An explicit `.withDurableRuns({ dir })` or a `home` argument to `defaultDurableRunsDir` still wins |

## Hardcoded Defaults

These values have sensible defaults but are not currently configurable via the builder:

| Value | Default | Where | Notes |
|-------|---------|-------|-------|
| Max sub-agent iterations | 4 | `packages/tools/src/` | Sub-agents capped at 4 iterations |
| Max recursion depth | 3 | `packages/tools/src/` | Nested sub-agent limit |
| Parent context forwarding | 2000 chars | `packages/tools/src/` | Max parent context sent to sub-agents |
| Memory decay half-life | 7 days | `packages/memory/src/` | Episodic memory decay rate |
| Compaction trigger | 6 iterations | `packages/reasoning/src/` | Steps before context compaction (local tier) |
