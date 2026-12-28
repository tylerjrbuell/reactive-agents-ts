// Run: bun test packages/runtime/tests/config-key-census.test.ts --timeout 15000
//
// Every key of the public AgentConfig schema (agent-config.ts and the schemas it
// pulls in: agent-config-gateway.ts, agent-config-sub-agents.ts, harness-schema.ts,
// reasoning-options-schema.ts, persona, channel routes), nested keys included,
// must be classified. The key list is derived from the schema AST, never copied
// by hand, so a new key with no row fails CI. Mirrors wither-census.test.ts.
//
// Statuses:
//   PROVEN  a named behavioral test turns red when the key's wiring is cut. With
//           `via`, the proof is the wither's own census proof: the key maps 1:1
//           onto that builder call (checked below) and the test names the wither.
//   WIRED   a reader was traced: `reader` is the non-schema source file that
//           consumes the key on the config -> builder -> runtime -> kernel path.
//           No key-level behavioral test is named yet. This status exists so an
//           unproven-but-read key is not mislabelled UNOBSERVABLE-DETERMINISTIC.
//   UNOBSERVABLE-DETERMINISTIC  its effect needs a live model or service (reason).
//   INFRA   a container or discriminant, not a setting of its own (reason).
//
// SILENT_KEYS is the separate list of keys with NO reader: a user can set them
// and nothing changes. The list may only shrink (SILENT_CEILING). Wiring or
// deleting a silent key is follow-up work for the owning warden; when one lands,
// move its row to CONFIG_KEY_PROOF and lower the ceiling.
//
// Two mechanical hops are checked for every key: (1) the first hop: changing the
// key's value changes `agentConfigToBuilderCalls()` output (config -> builder);
// (2) the reader file of a WIRED row exists and names the key.
import { describe, it, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SchemaAST } from "effect";
import { AgentConfigSchema, type AgentConfig } from "../src/agent-config.js";
import { agentConfigToBuilderCalls } from "../src/builder/config-calls.js";

type Proof =
  | { readonly status: "PROVEN"; readonly test: string; readonly via?: string }
  | { readonly status: "WIRED"; readonly reader: string; readonly as?: string }
  | { readonly status: "UNOBSERVABLE-DETERMINISTIC"; readonly reason: string }
  | { readonly status: "INFRA"; readonly reason: string };

type Silent = { readonly declaredIn: string; readonly note: string };

const proven = (test: string, via?: string): Proof => ({ status: "PROVEN", test, ...(via ? { via } : {}) });
/** `as`: the field name the reader uses when it differs from the key's leaf (a wither renamed it). */
const wired = (reader: string, as?: string): Proof => ({ status: "WIRED", reader, ...(as ? { as } : {}) });
const infra = (reason: string): Proof => ({ status: "INFRA", reason });
const unobservable = (reason: string): Proof => ({ status: "UNOBSERVABLE-DETERMINISTIC", reason });
const each = (keys: readonly string[], proof: Proof): Record<string, Proof> =>
  Object.fromEntries(keys.map((k) => [k, proof]));
const under = (prefix: string, leaves: readonly string[], proof: Proof): Record<string, Proof> =>
  each(leaves.map((l) => `${prefix}.${l}`), proof);

const CONTAINER = infra("container: presence alone sets nothing; its leaves are classified individually");
const DISCRIMINANT = infra("tagged-union discriminant (_tag) selecting the struct shape; not a setting");
const BSB = "builder-seam-behavioral.test.ts";
const R = "packages/runtime/src";
const RS = "packages/reasoning/src";
const K = `${RS}/kernel`;
const THINK = `${K}/capabilities/reason/think.ts`;
const TOOL_SURFACE = `${K}/capabilities/reason/tool-surface.ts`;
const SYNTH = `${R}/synthesis-resolve.ts`;
const SYNTH_KEYS = ["synthesis", "synthesisModel", "synthesisProvider", "synthesisTemperature"] as const;
const PERSONA_PROMPT = `${R}/builder/helpers.ts`;
const PERSONA_RENDERED = ["role", "background", "instructions", "tone", "traits", "responseStyle"] as const;
const MEMORY_LAYER = `${R}/runtime-memory-layer.ts`;
const LOGGER = "packages/observability/src/logging/logger-service.ts";
const BUDGETS = "packages/cost/src/budgets/budget-enforcer.ts";
const VERIFY_LAYER = `${R}/runtime.ts`;
const ROUTE_MATCH = "packages/channels/src/routing/match.ts";
const ROUTE_ENGINE = "packages/channels/src/routing/engine.ts";
const ROUTE_ACK = "packages/channels/src/routing/ack.ts";
const SHELL = "packages/tools/src/skills/shell-execution.ts";
const SUB_AGENT_EXEC = `${R}/builder/build-effect/sub-agent-executor.ts`;
const LOCAL_AGENT_TOOLS = `${R}/builder/build-effect/local-agent-tools.ts`;
const GATEWAY_SVC = "packages/gateway/src/services/gateway-service.ts";
const GATEWAY_ACCESS = "packages/gateway/src/policies/access-control.ts";
const CRON_REGISTRY = "packages/gateway/src/schedule/registry.ts";
const RI_RUNTIME = "packages/reactive-intelligence/src/runtime.ts";
const MCP_INIT = `${R}/builder/build-effect/tool-init-layer.ts`;

export const CONFIG_KEY_PROOF: Readonly<Record<string, Proof>> = {
  // ─── Identity and model ─────────────────────────────────────────────────────
  name: proven("../src/__tests__/builder-agent-id.test.ts", "withName"),
  profile: proven("harness-profile.test.ts", "withProfile"),
  agentId: proven("../src/__tests__/builder-agent-id.test.ts", "withAgentId"),
  provider: infra("provider selector; the 'test' value is the deterministic-test foundation exercised by nearly every test in the repo (wither census: withProvider INFRA)"),
  model: proven("model-routing-e2e.test.ts", "withModel"),
  systemPrompt: proven("../test/compose-desugar.test.ts", "withSystemPrompt"),
  persona: proven(BSB, "withPersona"),
  "persona.name": wired(`${R}/builder/build/build-effect.ts`),
  ...under("persona", PERSONA_RENDERED, wired(PERSONA_PROMPT)),
  temperature: wired(`${R}/runtime.ts`),
  maxTokens: wired(`${R}/runtime.ts`),
  numCtx: wired(`${R}/runtime.ts`),
  cacheTtl: wired("packages/llm-provider/src/runtime.ts"),
  cacheSystemPrompt: proven("with-cache-system-prompt.test.ts", "withModel"),
  thinking: wired(`${R}/runtime.ts`),
  "thinking.enabled": wired("packages/llm-provider/src/thinking/budget.ts"),
  "thinking.effort": wired("packages/llm-provider/src/providers/openai.ts"),
  "thinking.budgetTokens": wired("packages/llm-provider/src/thinking/budget.ts"),
  pricingRegistry: wired(`${R}/runtime.ts`),
  taskContext: proven(BSB, "withTaskContext"),

  // ─── Reasoning ──────────────────────────────────────────────────────────────
  reasoning: proven(BSB, "withReasoning"),
  "reasoning.defaultStrategy": wired(`${R}/engine/phases/strategy-select.ts`),
  "reasoning.enableStrategySwitching": wired(`${R}/runtime.ts`),
  "reasoning.maxStrategySwitches": wired(`${R}/runtime.ts`),
  "reasoning.fallbackStrategy": wired(`${R}/runtime.ts`),
  "reasoning.maxIterations": wired(`${RS}/strategies/budget/iteration-cap.ts`),
  "reasoning.auditRationale": wired(`${RS}/strategies/reactive.ts`),
  ...under("reasoning", SYNTH_KEYS, wired(SYNTH)),
  "reasoning.parallelToolCalls": wired(`${R}/runtime.ts`),
  "reasoning.observationSummary": wired(`${K}/capabilities/act/act.ts`),
  "reasoning.modelEscalation": CONTAINER,
  ...under(
    "reasoning.modelEscalation",
    ["model", "maxEscalations", "entropyThreshold", "stallIterations", "emptyArgsTurns"],
    wired(`${K}/policy/model-escalation.ts`),
  ),
  "reasoning.adaptive": CONTAINER,
  "reasoning.adaptive.enabled": wired(`${RS}/services/strategy-selection.ts`),
  "reasoning.strategies": CONTAINER,
  "reasoning.strategies.reactive": CONTAINER,
  "reasoning.strategies.reactive.maxIterations": wired(`${RS}/strategies/reactive.ts`),
  "reasoning.strategies.reactive.maxIterationsExplicit": wired(`${RS}/strategies/budget/iteration-cap.ts`),
  "reasoning.strategies.reactive.temperature": wired(`${RS}/strategies/reactive.ts`),
  "reasoning.strategies.reactive.nextMovesPlanning": wired(`${K}/capabilities/act/act.ts`),
  "reasoning.strategies.reactive.nextMovesPlanning.enabled": wired(`${K}/capabilities/decide/tool-gating.ts`),
  "reasoning.strategies.reactive.nextMovesPlanning.maxBatchSize": wired(`${K}/capabilities/act/guard.ts`),
  "reasoning.strategies.reactive.nextMovesPlanning.allowParallelBatching": wired(`${K}/capabilities/decide/tool-gating.ts`),
  ...under("reasoning.strategies.reactive", SYNTH_KEYS, wired(SYNTH)),
  "reasoning.strategies.planExecute": CONTAINER,
  ...under(
    "reasoning.strategies.planExecute",
    ["maxRefinements", "reflectionDepth", "stepKernelMaxIterations", "planMode", "stepRetries"],
    wired(`${RS}/strategies/plan-execute.ts`),
  ),
  ...under("reasoning.strategies.planExecute", SYNTH_KEYS, wired(SYNTH)),
  "reasoning.strategies.treeOfThought": CONTAINER,
  ...under(
    "reasoning.strategies.treeOfThought",
    ["breadth", "depth", "pruningThreshold", "maxCost", "skipBfsForTrivial"],
    wired(`${RS}/strategies/tree-of-thought.ts`),
  ),
  ...under("reasoning.strategies.treeOfThought", SYNTH_KEYS, wired(SYNTH)),
  "reasoning.strategies.reflexion": CONTAINER,
  ...under(
    "reasoning.strategies.reflexion",
    ["maxRetries", "selfCritiqueDepth", "kernelMaxIterations"],
    wired(`${RS}/strategies/reflexion.ts`),
  ),
  ...under("reasoning.strategies.reflexion", SYNTH_KEYS, wired(SYNTH)),

  // ─── Harness mechanism switches (.withHarness) ──────────────────────────────
  "reasoning.harness": proven(BSB, "withHarness"),
  "reasoning.harness.lazyDisclosure": wired(`${K}/capabilities/reason/resolve-think-surface.ts`),
  "reasoning.harness.toolDiscovery": wired(`${K}/capabilities/act/tool-capabilities.ts`),
  "reasoning.harness.toolIndex": wired(TOOL_SURFACE),
  "reasoning.harness.toolIndexMaxEntries": wired(THINK),
  "reasoning.harness.toolSchemaBudget": wired(`${R}/engine/tool-disclosure.ts`),
  "reasoning.harness.verboseRules": wired(`${RS}/assembly/stages/system-prompt.ts`),
  "reasoning.harness.recencyBudgetChars": wired(`${RS}/assembly/stages/project-results.ts`),
  "reasoning.harness.toolResultBudgetChars": wired(`${RS}/assembly/capability.ts`),
  "reasoning.harness.auditRationale": wired(THINK),
  "reasoning.harness.treeOfThoughtExploreBudgetMs": wired(`${RS}/strategies/tree-of-thought.ts`),
  "reasoning.harness.assemblyDebug": wired(THINK),
  "reasoning.harness.promptDumpPathPrefix": wired(THINK),
  "reasoning.harness.numCtxPolicy": wired(`${K}/capabilities/reason/prepare-think-gateway-call.ts`),
  "reasoning.harness.actOrAnswer": wired(`${K}/capabilities/reason/act-or-answer.ts`),
  "reasoning.harness.inputCoverage": wired(`${K}/contract/run-contract.ts`),
  "reasoning.harness.writeCoverage": wired(`${K}/contract/run-contract.ts`),
  "reasoning.harness.actionGrounding": wired(`${K}/capabilities/sense/action-grounding-gate.ts`),
  "reasoning.harness.verifyCommand": wired(`${K}/capabilities/sense/action-grounding-gate.ts`),
  "reasoning.harness.stableToolList": wired(TOOL_SURFACE),
  "reasoning.harness.compactCallConstraints": wired(`${K}/capabilities/attend/tool-formatting.ts`),
  "reasoning.harness.budgetAnswerTurn": wired(`${K}/loop/budget-answer-turn.ts`),
  "reasoning.harness.wrapUpReserve": wired(`${K}/loop/wrap-up-reserve.ts`),
  "reasoning.harness.leanThinking": wired(THINK),
  "reasoning.harness.computeOffload": wired(`${K}/loop/iterate-compute-offload-seam.ts`),
  "reasoning.harness.planToolCatalog": wired(THINK),
  "reasoning.harness.planBudget": wired(`${K}/loop/plan-budget.ts`),
  "reasoning.harness.autoTick": wired(`${K}/loop/iterate-follow-plan-seam.ts`),
  "reasoning.harness.bookkeepingRefund": wired(`${K}/loop/iterate-bookkeeping-refund-seam.ts`),
  "reasoning.harness.planRecon": wired(`${K}/policy/plan-recon.ts`),
  "reasoning.harness.parallelToolHint": wired(`${K}/capabilities/reason/parallel-tool-hint.ts`),
  "reasoning.harness.leanFinalTurn": wired(THINK),
  "reasoning.harness.resourceMeter": wired(`${K}/capabilities/reason/resource-meter-turn.ts`),
  "reasoning.harness.observationMasking": wired(`${RS}/assembly/stages/observation-masking.ts`),
  "reasoning.harness.observationMasking.enabled": wired(`${RS}/harness-observation-masking.ts`),
  "reasoning.harness.observationMasking.keepRecentToolResults": wired(`${RS}/assembly/stages/observation-masking.ts`),
  "reasoning.harness.observationMasking.minCharsToMask": wired(`${RS}/assembly/stages/observation-masking.ts`),
  "reasoning.harness.observationMasking.cadence": wired(`${RS}/assembly/stages/observation-masking.ts`),
  "reasoning.harness.observationMasking.batchStride": wired(`${RS}/assembly/stages/observation-masking.ts`),
  "reasoning.harness.observationMasking.minPromptTokensToMask": wired(`${RS}/assembly/stages/observation-masking.ts`),
  "reasoning.harness.observationMasking.spillover": wired(`${RS}/assembly/stages/observation-masking.ts`),
  "reasoning.harness.observationMasking.spillover.enabled": wired(`${RS}/harness-observation-masking.ts`),
  "reasoning.harness.observationMasking.spillover.minChars": wired(`${RS}/assembly/stages/observation-masking.ts`),
  "reasoning.harness.observationMasking.spillover.previewChars": wired(`${RS}/assembly/stages/observation-masking.ts`),
  "reasoning.harness.finalTurnThinking": wired(`${K}/capabilities/reason/final-turn-thinking.ts`),
  "reasoning.harness.fullToolSchemaFill": wired(TOOL_SURFACE),
  "reasoning.harness.inputPrefetch": wired(`${K}/capabilities/act/input-prefetch.ts`),
  "reasoning.harness.recallFromStart": wired(TOOL_SURFACE),
  "reasoning.harness.llmRecoveryBudget": wired(`${K}/capabilities/reason/think-call-recovery.ts`),
  "reasoning.harness.repetitionBackstop": wired(`${K}/capabilities/act/guard.ts`),
  // The cap resolver in harness-config.ts is the reader (guard.ts calls it).
  "reasoning.harness.repetitionBackstop.iterationFraction": wired(`${RS}/harness-config.ts`),
  "reasoning.harness.repetitionBackstop.maxCalls": wired(`${RS}/harness-config.ts`),
  "reasoning.harness.disabledGuards": wired(`${K}/capabilities/act/guard.ts`),

  // ─── Tools ──────────────────────────────────────────────────────────────────
  tools: proven(BSB, "withTools"),
  "tools.allowedTools": wired(`${K}/capabilities/reason/resolve-think-surface.ts`),
  "tools.focusedTools": wired(`${R}/engine/run-envelope-config.ts`),
  "tools.adaptive": wired(`${R}/engine/phases/agent-loop/setup/tool-schemas.ts`, "adaptiveToolFiltering"),
  "tools.terminal": wired(MCP_INIT),
  "tools.terminal.cwd": wired(SHELL),
  "tools.terminal.allowUnsafeCwd": wired(SHELL),
  "tools.terminal.timeoutMs": wired(SHELL),
  "tools.terminal.maxOutputChars": wired(SHELL),
  "tools.terminal.allowedCommands": wired(SHELL),
  "tools.terminal.additionalCommands": wired(SHELL),
  "tools.terminal.commandAccess": wired(SHELL),
  "tools.terminal.commandAccess.capabilities": wired("packages/tools/src/skills/shell-command-catalog.ts"),
  "tools.terminal.commandAccess.commands": wired("packages/tools/src/skills/shell-command-catalog.ts"),
  "tools.terminal.sandbox": wired("packages/tools/src/skills/scoped-shell.ts"),
  "tools.terminal.readOnlyShell": wired("packages/tools/src/skills/shell-input-denial.ts"),
  "tools.terminal.trustedCommands": wired("packages/tools/src/skills/shell-execute-definition.ts"),
  "tools.terminal.allowlistMode": wired("packages/tools/src/skills/shell-input-denial.ts"),
  "tools.builtins": wired(`${R}/builder/builtins-option.ts`),
  "tools.disclosure": wired(`${R}/engine/tool-disclosure.ts`),
  "tools.schemaBudget": wired("packages/tools/src/skills/discover-tools.ts"),
  "tools.riskLevels": wired(`${R}/tool-risk-levels.ts`),
  "tools.maxCallsPerTool": wired(`${K}/capabilities/decide/tool-call-budget.ts`),
  // build-effect.ts binds it as the agent's AgentWorkspace layer (each run's file root).
  "tools.workspace": wired(`${R}/builder/build/build-effect.ts`),
  "tools.workspaceContext": wired(`${R}/engine/execute-run-config.ts`),
  "tools.additionalRoots": wired(`${R}/engine/execute-run-config.ts`),
  "tools.additionalRoots[].path": wired("packages/tools/src/skills/path-policy.ts"),
  "tools.additionalRoots[].access": wired("packages/tools/src/skills/path-policy.ts"),
  "tools.webSearch": wired(`${R}/builder/build-effect/web-search-registration.ts`),
  "tools.webSearch.providers": wired("packages/tools/src/skills/web-search.ts"),

  // ─── Guardrails, memory ─────────────────────────────────────────────────────
  guardrails: proven(BSB, "withGuardrails"),
  ...under("guardrails", ["injection", "pii", "toxicity", "customBlocklist"], wired(`${R}/runtime.ts`)),
  memory: proven("memory-off-no-ambient-stack.test.ts", "withMemory"),
  "memory.tier": wired(`${R}/runtime.ts`, "memoryTier"),
  "memory.dbPath": wired(MEMORY_LAYER),
  ...under("memory", ["maxEntries", "capacity", "evictionPolicy", "retainDays", "importanceThreshold"], wired(MEMORY_LAYER)),
  "memory.experienceLearning": wired(`${R}/engine/bootstrap/skill-postprocess.ts`, "enableExperienceLearning"),
  "memory.memoryConsolidation": wired(`${R}/engine/execute-run-config.ts`, "enableMemoryConsolidation"),

  // ─── Observability, logging, cost ───────────────────────────────────────────
  observability: proven("observability-verbosity.test.ts", "withObservability"),
  "observability.verbosity": wired(`${R}/engine/execute-obs-wiring.ts`),
  "observability.live": wired(`${R}/runtime.ts`),
  "observability.file": wired(`${R}/runtime.ts`),
  "observability.logModelIO": wired(`${R}/engine/execute-obs-wiring.ts`),
  "observability.checklist": wired(`${R}/observability-engine-fields.ts`),
  "observability.cortex": wired(`${R}/cortex-reporter.ts`),
  "observability.cortex.url": wired(`${R}/cortex-reporter.ts`),
  "observability.telemetry": wired(`${R}/runtime.ts`, "telemetryConfig"),
  "observability.telemetry.mode": wired("packages/observability/src/telemetry/telemetry-collector.ts"),
  "observability.telemetry.privacy": wired("packages/observability/src/telemetry/telemetry-collector.ts"),
  ...under("observability.telemetry.privacy", ["epsilon", "sensitivity", "minClamp"], wired("packages/observability/src/telemetry/privacy-preserver.ts")),
  "observability.logging": wired(`${R}/runtime-logger-tap-layer.ts`),
  ...under("observability.logging", ["level", "format", "output", "filePath", "maxFileSizeBytes", "maxFiles"], wired(LOGGER)),
  "observability.tracing": wired(`${R}/builder/build-effect/tracing-layer.ts`),
  "observability.tracing.dir": wired(`${R}/builder/build-effect/tracing-layer.ts`),
  "observability.health": wired(`${R}/builder/build-effect/health-layer.ts`),
  "observability.audit": wired(`${R}/engine/phases/audit.ts`),
  "observability.costs": wired(`${R}/runtime.ts`, "costTrackingOptions"),
  ...under("observability.costs", ["perRequest", "perSession", "daily", "monthly"], wired(BUDGETS)),
  logging: wired(`${R}/runtime-logger-tap-layer.ts`),
  ...under("logging", ["level", "format", "output", "filePath", "maxFileSizeBytes", "maxFiles"], wired(LOGGER)),
  costTracking: proven("approval-resume-semantic-cache.test.ts", "withCostTracking"),
  ...under("costTracking", ["perRequest", "perSession", "daily", "monthly"], wired(BUDGETS)),

  // ─── Execution ──────────────────────────────────────────────────────────────
  execution: CONTAINER,
  "execution.maxIterations": proven(BSB, "withMaxIterations"),
  "execution.minIterations": proven(BSB, "withMinIterations"),
  "execution.timeoutMs": proven(BSB, "withTimeout"),
  "execution.retryPolicy": wired(`${R}/llm-retry.ts`),
  "execution.retryPolicy.maxRetries": wired(`${R}/llm-retry.ts`),
  "execution.retryPolicy.backoffMs": wired(`${R}/llm-retry.ts`),
  "execution.strictValidation": proven("build-validation.test.ts", "withStrictValidation"),
  "execution.llmTimeoutMs": proven("llm-timeout-builder.test.ts", "withLlmTimeout"),

  // ─── Gateway ────────────────────────────────────────────────────────────────
  gateway: proven("gateway-start.test.ts", "withGateway"),
  "gateway.timezone": wired("packages/gateway/src/services/scheduler-service.ts"),
  "gateway.heartbeat": wired("packages/gateway/src/services/scheduler-service.ts"),
  "gateway.heartbeat.intervalMs": wired(`${R}/builder/build-effect/agent-instantiation.ts`),
  "gateway.heartbeat.instruction": wired("packages/gateway/src/services/scheduler-service.ts"),
  "gateway.heartbeat.maxConsecutiveSkips": wired("packages/gateway/src/services/gateway-service.ts"),
  "gateway.crons": wired(CRON_REGISTRY),
  ...under("gateway.crons[]", ["schedule", "instruction", "agentId", "priority", "timezone", "enabled"], wired(CRON_REGISTRY)),
  "gateway.webhooks": wired("packages/gateway/src/ingress/ingress-server.ts"),
  ...under("gateway.webhooks[]", ["path", "adapter", "secret", "events"], wired("packages/gateway/src/services/webhook-service.ts")),
  "gateway.policies": CONTAINER,
  ...under("gateway.policies", ["dailyTokenBudget", "maxActionsPerHour", "heartbeatPolicy", "mergeWindowMs"], wired(GATEWAY_SVC)),
  "gateway.policies.requireApprovalFor": proven("gateway-approval-wire.test.ts"),
  "gateway.persistMemoryAcrossRuns": wired(`${R}/builder/build-effect/agent-instantiation.ts`),
  "gateway.queue": wired(`${R}/agent/gateway-runner.ts`),
  "gateway.queue.capacity": wired(`${R}/agent/gateway-inbound-queue.ts`),
  "gateway.queue.overflow": wired(`${R}/agent/gateway-inbound-queue.ts`),
  "gateway.port": wired(`${R}/agent/gateway-runner.ts`),
  "gateway.ingress": wired(`${R}/agent/gateway-runner.ts`),
  "gateway.ingress.channels": wired(`${R}/agent/gateway-ingress.ts`),
  "gateway.accessControl": wired(`${R}/agent/gateway-runner.ts`),
  "gateway.accessControl.accessPolicy": wired(GATEWAY_SVC),
  ...under("gateway.accessControl", ["allowedSenders", "blockedSenders", "unknownSenderAction"], wired(GATEWAY_ACCESS)),
  "gateway.accessControl.replyToUnknown": wired(GATEWAY_SVC),
  "gateway.accessControl.mode": wired(`${R}/agent/chat-manager-factory.ts`),
  "gateway.accessControl.sessionTtlDays": wired(`${R}/agent/chat-manager-factory.ts`),

  // ─── Channel routes (RouteSpec, owned by @reactive-agents/channels) ─────────
  channelRoutes: proven("with-channels-gateway.test.ts", "withChannels"),
  ...under("channelRoutes[]", ["id", "enabled", "priority", "allow", "deny", "owners", "open", "senderTools", "deniedReply", "groups", "match"], wired(ROUTE_MATCH)),
  "channelRoutes[].match.channelId": wired(ROUTE_MATCH),
  "channelRoutes[].match.conversation": wired(ROUTE_MATCH),
  "channelRoutes[].match.conversationIds": wired(ROUTE_MATCH),
  "channelRoutes[].match.when": wired(ROUTE_MATCH),
  "channelRoutes[].match.when._tag": DISCRIMINANT,
  "channelRoutes[].match.when.name": wired(ROUTE_MATCH),
  "channelRoutes[].match.when.patterns": wired(ROUTE_MATCH),
  "channelRoutes[].target": wired(ROUTE_ENGINE),
  "channelRoutes[].target.agentId": wired(ROUTE_ENGINE),
  "channelRoutes[].session": wired(ROUTE_ENGINE),
  "channelRoutes[].senderTools._tag": DISCRIMINANT,
  "channelRoutes[].senderTools.tools": wired(ROUTE_MATCH),
  ...under("channelRoutes[]", ["turnTimeoutMs", "maxTurnsPerSenderPerHour", "maxTurnsPerHour", "maxIterations", "failureNotice", "resetCommands", "batchWindowMs", "midRun", "minGapMs", "ack"], wired(ROUTE_ENGINE)),
  "channelRoutes[].maxCostPerDayUsd": wired("packages/channels/src/routing/meter.ts"),
  ...under("channelRoutes[].ack", ["afterMs", "text", "typing", "source", "modelTimeoutMs"], wired(ROUTE_ACK)),

  // ─── MCP servers ────────────────────────────────────────────────────────────
  mcpServers: proven("builder-mcp-registry.test.ts", "withMCP"),
  ...under("mcpServers[]", ["name", "transport", "command", "args", "endpoint", "cwd"], wired(MCP_INIT)),
  "mcpServers[].env": wired("packages/tools/src/mcp/mcp-client.ts"),
  "mcpServers[].headers": wired("packages/tools/src/mcp/mcp-client.ts"),
  "mcpServers[].auth": wired("packages/tools/src/mcp/auth/stored-login.ts"),
  "mcpServers[].readOnly": wired("packages/tools/src/mcp/read-only-classification.ts"),
  "mcpServers[].trustAnnotations": wired("packages/tools/src/mcp/read-only-classification.ts"),
  "mcpServers[].trustMode": wired("packages/tools/src/mcp/read-only-classification.ts"),

  // ─── Reactive intelligence ──────────────────────────────────────────────────
  reactiveIntelligence: wired(`${R}/runtime.ts`),
  "reactiveIntelligence.enabled": wired(`${R}/runtime.ts`),
  "reactiveIntelligence.entropy": wired("packages/reactive-intelligence/src/sensor/entropy-sensor-service.ts"),
  "reactiveIntelligence.entropy.enabled": wired(RI_RUNTIME),
  "reactiveIntelligence.entropy.tokenEntropy": wired("packages/reactive-intelligence/src/sensor/entropy-sensor-service.ts"),
  "reactiveIntelligence.entropy.semanticEntropy": wired("packages/reactive-intelligence/src/sensor/entropy-sensor-service.ts"),
  "reactiveIntelligence.controller": wired(RI_RUNTIME),
  "reactiveIntelligence.controller.earlyStop": wired("packages/reactive-intelligence/src/controller/controller-service.ts"),
  "reactiveIntelligence.controller.strategySwitch": wired("packages/reactive-intelligence/src/controller/controller-service.ts"),
  "reactiveIntelligence.learning": wired(RI_RUNTIME),
  "reactiveIntelligence.learning.skillSynthesis": wired("packages/reactive-intelligence/src/learning/learning-engine.ts"),
  "reactiveIntelligence.learning.banditStrategySelection": wired(RI_RUNTIME),
  "reactiveIntelligence.learning.banditStrategySelection.enabled": wired(RI_RUNTIME),
  "reactiveIntelligence.learning.banditStrategySelection.armIds": wired(RI_RUNTIME),
  "reactiveIntelligence.telemetry": wired(`${R}/engine/telemetry-gate.ts`),
  "reactiveIntelligence.telemetry.enabled": wired(`${R}/engine/telemetry-gate.ts`),
  "reactiveIntelligence.telemetry.endpoint": wired(`${R}/engine/telemetry-gate.ts`),
  "reactiveIntelligence.notice": wired(`${R}/engine/execute-telemetry-notice.ts`),
  "reactiveIntelligence.models": wired("packages/reactive-intelligence/src/sensor/entropy-sensor-service.ts"),
  "reactiveIntelligence.calibrationDbPath": wired(RI_RUNTIME),

  // ─── Quality, guards, output ────────────────────────────────────────────────
  fallbacks: proven("fallback.test.ts", "withFallbacks"),
  "fallbacks.providers": wired(`${R}/runtime-llm-fallback.ts`),
  "fallbacks.chain": wired(`${R}/runtime-llm-fallback.ts`),
  ...under(
    "fallbacks.chain[]",
    ["provider", "model", "baseUrl", "temperature", "maxTokens", "numCtx", "thinking", "cacheTtl"],
    wired("packages/llm-provider/src/fallback-chain.ts"),
  ),
  "fallbacks.failoverOnAuth": wired(`${R}/runtime-llm-fallback.ts`),
  "fallbacks.failoverOnAllErrors": wired(`${R}/runtime-llm-fallback.ts`),
  verification: proven(BSB, "withVerification"),
  ...under(
    "verification",
    ["semanticEntropy", "factDecomposition", "multiSource", "selfConsistency", "nli", "hallucinationDetection", "hallucinationThreshold", "passThreshold", "riskThreshold", "useLLMTier"],
    wired(VERIFY_LAYER),
  ),
  "verification.onReject": wired(`${R}/engine/phases/agent-loop/verification-quality-gate.ts`),
  grounding: proven(BSB, "withGrounding"),
  "grounding.mode": wired(`${K}/loop/runner-helpers/grounding-block.ts`),
  "grounding.tolerance": wired(`${K}/capabilities/verify/verifier.ts`),
  "grounding.maxRetries": wired(`${K}/loop/runner-helpers/grounding-block.ts`),
  fabricationGuard: proven("fabrication-guard-rail.test.ts", "withFabricationGuard"),
  stallPolicy: proven(BSB, "withStallPolicy"),
  "stallPolicy.ignoredNudgeTolerance": wired(`${K}/loop/runner-helpers/stall-deliverable.ts`),
  "stallPolicy.escalateNudgeContent": wired(`${K}/loop/runner-helpers/stall-deliverable.ts`),
  "stallPolicy.stallThreshold": wired(`${K}/loop/runner-helpers/stall-deliverable.ts`),
  horizonProfile: unobservable("long-horizon guard scaling only diverges from the absolute-count default over a real many-iteration live-model run (wither census: withLongHorizon); see packages/benchmarks/tests/long-horizon-arm.test.ts"),
  adaptiveHarness: unobservable("adaptive plan compilation only changes tool-call trajectories over a real multi-step live-model run (wither census: withAdaptiveHarness); see packages/benchmarks/tests/adaptive-ablation-session.test.ts"),
  outputSchema: proven(BSB, "withOutputSchema"),
  outputSchemaOptions: infra("options bag for outputSchema; maps to no builder call on its own (config-calls.ts); its leaves are classified individually"),
  "outputSchemaOptions.mode": wired(`${R}/agent/run-task-effect.ts`),
  "outputSchemaOptions.onParseFail": wired(`${R}/agent/run-task-effect.ts`),
  "outputSchemaOptions.abstainBelow": wired(`${R}/agent/run-task-effect.ts`),
  requiredTools: proven(BSB, "withRequiredTools"),
  "requiredTools.tools": wired(`${K}/capabilities/act/guard.ts`),
  "requiredTools.adaptive": wired(`${R}/engine/phases/agent-loop/setup/classifier.ts`),
  "requiredTools.maxRetries": wired(`${K}/loop/turn-guard-operations.ts`, "maxRequiredToolRetries"),
  budget: proven(BSB, "withBudget"),
  "budget.tokenLimit": wired(`${K}/capabilities/decide/budget-signal.ts`),
  "budget.costLimit": wired(`${K}/capabilities/decide/budget-signal.ts`),
  "budget.warningRatio": wired(`${K}/capabilities/decide/budget-signal.ts`),
  "budget.strict": wired(`${K}/capabilities/decide/budget-signal.ts`),
  circuitBreaker: proven(BSB),
  "circuitBreaker.failureThreshold": wired("packages/llm-provider/src/circuit-breaker.ts"),
  "circuitBreaker.cooldownMs": wired("packages/llm-provider/src/circuit-breaker.ts"),
  "circuitBreaker.halfOpenRequests": wired("packages/llm-provider/src/circuit-breaker.ts"),
  rateLimiting: CONTAINER,
  ...under("rateLimiting", ["requestsPerMinute", "tokensPerMinute", "maxConcurrent"], wired("packages/llm-provider/src/rate-limiter.ts")),
  skillPersistence: proven("../src/__tests__/builder-with-skill-persistence.test.ts", "withSkillPersistence"),
  debrief: proven("debrief-independent.test.ts", "withDebrief"),
  calibration: wired(`${R}/engine/phases/agent-loop/setup/calibration.ts`),
  "calibration.mode": wired(`${R}/calibration-resolver.ts`),
  "calibration.learned": wired(`${R}/engine/phases/agent-loop/setup/calibration.ts`, "learnedCalibration"),
  "calibration.community": wired(`${R}/engine/phases/agent-loop/setup/calibration.ts`, "communityCalibration"),
  durableRuns: proven("durable-crash-e2e.test.ts", "withDurableRuns"),
  "durableRuns.dir": wired(`${R}/engine/execute-stream.ts`),
  "durableRuns.checkpointEvery": wired(`${R}/engine/execute-stream.ts`),
  "durableRuns.retention": wired(`${R}/engine/execute-stream.ts`),
  ...under("durableRuns.retention", ["keepCompleted", "maxAgeDays", "compactCheckpoints"], wired(`${R}/services/run-store-retention.ts`)),
  approvalPolicy: proven(BSB, "withApprovalPolicy"),
  "approvalPolicy.mode": wired(`${K}/capabilities/act/approval-gate.ts`),
  "approvalPolicy.tools": wired(`${K}/capabilities/act/approval-gate.ts`),
  "approvalPolicy.commands": wired(`${R}/builder/build-effect/approval-autofeed.ts`),
  "approvalPolicy.timeoutMs": wired(`${K}/capabilities/act/approval-gate.ts`),
  userInteraction: proven("server/interaction-rail.test.ts", "withUserInteraction"),
  "userInteraction.timeoutMs": wired(`${R}/builder/build/build-effect.ts`),

  // ─── Skills and meta-tools ──────────────────────────────────────────────────
  skills: proven("skills-system-prompt-separation.test.ts", "withSkills"),
  ...under("skills", ["paths", "activate", "global", "workspace"], wired(`${R}/runtime-skills-layer.ts`)),
  metaTools: proven("meta-tools-default-surface.test.ts", "withMetaTools"),
  ...under("metaTools", ["brief", "find", "pulse", "recall", "relate", "todo", "checkpoint"], wired(`${K}/capabilities/act/tool-capabilities.ts`)),
  "metaTools.todoGuidance": wired(THINK, "checklistGuidance"),
  "metaTools.todoGuidance.reminder": wired(THINK),
  "metaTools.todoGuidance.systemLine": wired(THINK),
  "metaTools.harnessSkill": wired(`${R}/builder/meta-tools-resolution.ts`),
  "metaTools.harnessSkill.frontier": wired(`${R}/harness-resolver.ts`),
  "metaTools.harnessSkill.local": wired(`${R}/harness-resolver.ts`),
  "metaTools.findConfig": wired(`${K}/capabilities/act/tool-capabilities.ts`),
  ...under("metaTools.findConfig", ["autoStoreThreshold", "minRagScore", "webFallback", "preferredScope"], wired("packages/tools/src/skills/find.ts")),
  "metaTools.pulseConfig": wired(`${K}/capabilities/act/meta-tool-handlers.ts`),
  "metaTools.pulseConfig.includeControllerDecisions": wired(`${K}/capabilities/act/pulse-config.ts`),
  "metaTools.pulseConfig.includeBehavior": wired(`${K}/capabilities/act/pulse-config.ts`),
  "metaTools.recallConfig": wired(`${K}/capabilities/act/tool-capabilities.ts`),
  "metaTools.recallConfig.previewLength": wired("packages/tools/src/skills/recall.ts"),
  "metaTools.recallConfig.autoFullThreshold": wired("packages/tools/src/skills/recall.ts"),
  "metaTools.recallConfig.maxEntries": wired("packages/tools/src/skills/recall.ts"),
  "metaTools.recallConfig.maxTotalBytes": wired("packages/tools/src/skills/recall.ts"),

  // ─── Sub-agents, documents, routing ─────────────────────────────────────────
  agentTools: CONTAINER,
  "agentTools[].name": wired(`${R}/builder/build-effect/tool-mcp-registrations.ts`),
  "agentTools[].agent": proven(BSB, "withAgentTool"),
  ...under("agentTools[].agent", ["name", "description", "provider", "model", "tools", "maxIterations", "systemPrompt", "persona", "parameters", "requiresApproval", "timeoutMs", "maxCallsPerTool", "access"], wired(LOCAL_AGENT_TOOLS)),
  "agentTools[].agent.persona.name": wired(LOCAL_AGENT_TOOLS),
  ...under("agentTools[].agent.persona", PERSONA_RENDERED, wired(PERSONA_PROMPT)),
  "agentTools[].remoteUrl": wired(`${R}/builder/build-effect/remote-agent-tools.ts`),
  dynamicSubAgents: proven("subagent/nesting-depth.test.ts", "withDynamicSubAgents"),
  ...under("dynamicSubAgents", ["maxIterations", "maxRecursionDepth", "model", "allowedModels", "charter"], wired(SUB_AGENT_EXEC)),
  "dynamicSubAgents.timeoutMs": wired(`${R}/builder/build-effect/tool-mcp-registrations.ts`),
  "dynamicSubAgents.tools": wired(`${R}/builder/build-effect/sub-agent-delegation-policy.ts`),
  ...under("dynamicSubAgents.tools", ["allow", "deny", "access"], wired(`${R}/builder/build-effect/sub-agent-delegation-policy.ts`)),
  verificationStep: proven(BSB, "withVerificationStep"),
  "verificationStep.mode": wired(`${R}/engine/phases/agent-loop/reasoning-harness-hooks.ts`),
  "verificationStep.prompt": wired(`${R}/engine/phases/agent-loop/reasoning-harness-hooks.ts`),
  documents: proven("meta-tools-default-surface.test.ts", "withDocuments"),
  ...under("documents[]", ["source", "content", "format", "chunkStrategy", "maxChunkSize", "allowPrivateHosts"], wired(`${R}/context-ingestion.ts`)),
  modelRouting: proven("model-routing-e2e.test.ts", "withModelRouting"),
  "modelRouting.tierModels": wired(`${R}/engine/phases/cost-route.ts`),
  // Read by tier name (`tierModels?.[tier]`, cost capability-rail.ts); the pool names each tier.
  ...under("modelRouting.tierModels", ["haiku", "sonnet", "opus"], wired(`${R}/engine/phases/adaptive-model-pool.ts`)),
  "modelRouting.minTier": wired(`${R}/engine/phases/cost-route.ts`),

  // ─── Feature flags ──────────────────────────────────────────────────────────
  features: CONTAINER,
  "features.guardrails": proven(BSB, "withGuardrails"),
  "features.verification": proven(BSB, "withVerification"),
  "features.costTracking": proven("approval-resume-semantic-cache.test.ts", "withCostTracking"),
  "features.reasoning": proven(BSB, "withReasoning"),
  "features.tools": proven(BSB, "withTools"),
  "features.memory": proven("memory-off-no-ambient-stack.test.ts", "withMemory"),
  "features.observability": proven("observability-verbosity.test.ts", "withObservability"),
  "features.killSwitch": proven(BSB, "withKillSwitch"),
  "features.prompts": wired(`${R}/runtime.ts`),
  "features.audit": wired(`${R}/engine/phases/audit.ts`),
  "features.selfImprovement": wired(`${R}/engine/phases/agent-loop/reasoning-post-think.ts`),
  "features.healthCheck": wired(`${R}/builder/build-effect/health-layer.ts`),
  "features.reactiveIntelligence": wired(`${R}/runtime.ts`),
  "features.streaming": wired(`${R}/engine/execute-stream.ts`, "streamDensity"),
};

/**
 * Keys with NO reader (traced 2026-12-09): setting them changes nothing. Each
 * row names the file that declares the key and why no reader was found.
 * Shrink-only: wire or delete a key, move it to CONFIG_KEY_PROOF, lower
 * SILENT_CEILING. Never add a row to make a new key pass. A row declared in
 * packages/runtime must carry `@deprecated` JSDoc at its declaration (checked
 * below) so a builder sees it does nothing; rows declared elsewhere are wire
 * candidates for that package's owner (2026-12-10).
 */
export const SILENT_KEYS: Readonly<Record<string, Silent>> = {
  "reasoning.adaptive.learning": {
    declaredIn: `${R}/reasoning-options-schema.ts`,
    note: "reasoning strategy-selection.ts reads only adaptive.enabled; no code reads adaptive.learning",
  },
  "reasoning.strategies.reactive.toolElaboration": {
    declaredIn: `${RS}/types/config.ts`,
    note: "reactive.ts copies it onto the kernel input (kernel-state.ts toolElaboration), which nothing reads since buildToolElaborationInjection was deleted 2026-11-18 (tool-gating.ts)",
  },
  "reasoning.strategies.reactive.toolElaboration.enabled": {
    declaredIn: `${RS}/types/config.ts`,
    note: "child of the unread toolElaboration bag (see parent row)",
  },
  "reasoning.strategies.reactive.toolElaboration.maxHintsPerTool": {
    declaredIn: `${RS}/types/config.ts`,
    note: "child of the unread toolElaboration bag; only a type field in tool-gating.ts",
  },
  "reactiveIntelligence.entropy.trajectoryTracking": {
    declaredIn: `${R}/agent-config.ts`,
    note: "declared in reactive-intelligence types.ts with a default; no code reads it",
  },
  "reactiveIntelligence.controller.branching": {
    declaredIn: `${R}/agent-config.ts`,
    note: "declared in reactive-intelligence types.ts with a default; controller-service.ts has no branching evaluator",
  },
  "reactiveIntelligence.controller.causalAttribution": {
    declaredIn: `${R}/agent-config.ts`,
    note: "declared in reactive-intelligence types.ts with a default; no code reads it",
  },
  "reactiveIntelligence.controller.contextCompression": {
    declaredIn: `${R}/agent-config.ts`,
    note: "misleading, not fully readerless: its compress evaluator was deleted (RI controller census 2026-11-06). Setting it alone still composes the controller layer (the OR in reactive-intelligence runtime.ts), which runs toolFailureRedirect, but nothing compresses context",
  },
  "reactiveIntelligence.learning.skillDir": {
    declaredIn: `${R}/agent-config.ts`,
    note: "declared in reactive-intelligence types.ts; the only skillDir in source is an unrelated local in skill-registry.ts",
  },
  "metaTools.pulseConfig.useLLMRecommendation": {
    declaredIn: `${R}/agent-config.ts`,
    note: "runtime-construction.ts deliberately does not forward it ('no kernel counterpart'); pulse never reads it",
  },
  "gateway.heartbeat.policy": {
    declaredIn: `${R}/agent-config-gateway.ts`,
    note: "gateway-service.ts builds the adaptive heartbeat policy from policies.heartbeatPolicy only; nothing reads heartbeat.policy",
  },
};

/** Shrink-only ceiling for SILENT_KEYS. Lower it when a silent key is wired or deleted. */
const SILENT_CEILING = 11;

// ─── Key enumeration (derived from the schema AST) ─────────────────────────────

type AST = SchemaAST.AST;

/** The non-undefined alternatives of an AST, through unions, refinements and transformations. */
function membersOf(ast: AST): readonly AST[] {
  switch (ast._tag) {
    case "Union":
      return ast.types.flatMap(membersOf);
    case "Refinement":
      return membersOf(ast.from);
    case "Transformation":
      return membersOf(ast.to);
    case "UndefinedKeyword":
      return [];
    default:
      return [ast];
  }
}

const isStruct = (ast: AST): ast is SchemaAST.TypeLiteral =>
  ast._tag === "TypeLiteral" && ast.propertySignatures.length > 0;

/** Every key path in the schema: `a.b`, array elements as `a[].b`. Record entries are user data, not keys. */
export function configKeyPaths(root: AST = AgentConfigSchema.ast): readonly string[] {
  const out = new Set<string>();
  const walk = (ast: AST, prefix: string): void => {
    for (const m of membersOf(ast)) {
      if (m._tag === "TypeLiteral") {
        for (const p of m.propertySignatures) {
          const key = `${prefix}${prefix && !prefix.endsWith("[]") ? "." : prefix ? "." : ""}${String(p.name)}`;
          out.add(key);
          walk(p.type, key);
        }
      } else if (m._tag === "TupleType") {
        for (const r of m.rest) walk(r.type, `${prefix}[]`);
      }
    }
  };
  walk(root, "");
  return [...out];
}

const segmentsOf = (path: string): readonly string[] =>
  path.split(".").flatMap((s) => (s.endsWith("[]") ? [s.slice(0, -2), "[]"] : [s]));

const leafOf = (path: string): string => {
  const segs = segmentsOf(path).filter((s) => s !== "[]");
  return segs[segs.length - 1] ?? path;
};

// ─── First hop: config -> builder calls ────────────────────────────────────────

const ABSENT = Symbol("absent");
type Value = unknown | typeof ABSENT;

/** Candidate scalar values for a leaf, in order. Empty for a pure container. */
function candidates(ast: AST): readonly unknown[] {
  const out: unknown[] = [];
  for (const m of membersOf(ast)) {
    switch (m._tag) {
      case "Literal":
        out.push(m.literal);
        break;
      case "BooleanKeyword":
        out.push(true, false);
        break;
      case "StringKeyword":
        out.push("census-a", "census-b");
        break;
      case "NumberKeyword":
        out.push(3, 4);
        break;
      case "TupleType": {
        const elem = m.rest[0]?.type;
        if (elem === undefined) break;
        const inner = candidates(elem);
        if (inner.length > 0) for (const c of inner) out.push([c]);
        break;
      }
      case "TypeLiteral":
        if (m.propertySignatures.length === 0 && m.indexSignatures.length > 0) {
          const value = m.indexSignatures[0]!.type;
          const v = candidates(value)[0] ?? requiredDefaults(value);
          out.push({ "census-a": v }, { "census-b": v });
        }
        break;
      case "UnknownKeyword":
        out.push("census-a", "census-b");
        break;
      default:
        break;
    }
  }
  return out;
}

/** An object holding only the required properties of the first struct member, sampled. */
function requiredDefaults(ast: AST): unknown {
  const struct = membersOf(ast).find(isStruct);
  if (struct === undefined) {
    const tuple = membersOf(ast).find((m) => m._tag === "TupleType");
    if (tuple !== undefined && tuple._tag === "TupleType" && tuple.rest[0] !== undefined) {
      return [requiredDefaults(tuple.rest[0].type)];
    }
    return candidates(ast)[0];
  }
  const obj: Record<string, unknown> = {};
  for (const p of struct.propertySignatures) {
    if (p.isOptional) continue;
    obj[String(p.name)] = candidates(p.type)[0] ?? requiredDefaults(p.type);
  }
  return obj;
}


/**
 * A config that sets `path` to its `variant`-th sample value. Parents get only
 * their required fields. `ABSENT` leaves the key unset (an optional key).
 */
function configWith(path: string, variant: 0 | 1): { readonly config: Value; readonly varied: boolean } {
  let varied = true;
  const build = (ast: AST, segs: readonly string[], optional: boolean): Value => {
    if (segs.length === 0) {
      const cs = candidates(ast);
      if (cs.length === 0) {
        // A struct-valued key: its leaves carry the first-hop check.
        varied = false;
        return requiredDefaults(ast);
      }
      if (variant === 0) return cs[0];
      if (cs.length > 1) return cs[1];
      if (optional) return ABSENT;
      varied = false;
      return cs[0];
    }
    const [seg, ...rest] = segs;
    if (seg === "[]") {
      const tuple = membersOf(ast).find((m) => m._tag === "TupleType");
      if (tuple === undefined || tuple._tag !== "TupleType" || tuple.rest[0] === undefined) return ABSENT;
      const v = build(tuple.rest[0].type, rest, false);
      return v === ABSENT ? [] : [v];
    }
    const struct = membersOf(ast).find(
      (m): m is SchemaAST.TypeLiteral => isStruct(m) && m.propertySignatures.some((p) => String(p.name) === seg),
    );
    if (struct === undefined) return ABSENT;
    const obj = requiredDefaults(struct) as Record<string, unknown>;
    const prop = struct.propertySignatures.find((p) => String(p.name) === seg)!;
    const v = build(prop.type, rest, prop.isOptional);
    if (v === ABSENT) delete obj[seg!];
    else obj[seg!] = v;
    return obj;
  };
  return { config: build(AgentConfigSchema.ast, segmentsOf(path), false), varied };
}

/** Root fields some keys need before they map to any builder call. */
const FIRST_HOP_CONTEXT: Readonly<Record<string, Partial<AgentConfig>>> = {
  outputSchemaOptions: { outputSchema: { type: "object" } },
};

const contextFor = (path: string): Partial<AgentConfig> =>
  FIRST_HOP_CONTEXT[segmentsOf(path)[0] ?? ""] ?? {};

const callsFor = (config: Value, path: string) =>
  agentConfigToBuilderCalls({ ...contextFor(path), ...(config as AgentConfig) });

/** Keys whose value cannot reach the builder call list by design (reason required). */
const FIRST_HOP_EXEMPT: Readonly<Record<string, string>> = {
  "agentTools[].name":
    "the sampled row has only the required name; config-calls.ts maps a row to withAgentTool/withRemoteAgent only when agent or remoteUrl is set, and then passes name as the first argument",
};

/** Containers and discriminants: their own value is not a setting. */
const firstHopApplies = (path: string): boolean => {
  const proof = CONFIG_KEY_PROOF[path];
  if (proof?.status === "INFRA") return false;
  return !(path in FIRST_HOP_EXEMPT);
};

// ─── Census ────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const SCHEMA_FILES = /agent-config(-gateway|-sub-agents)?\.ts$|harness-schema\.ts$|reasoning-options-schema\.ts$|builder\/(types|to-config|config-calls|config-source)\.ts$/;
// A wither only writes builder state; citing it as the reader would hide a key that is stored but never read.
const WRITE_ONLY_HOPS = /builder\/withers\/|wither-applies\.ts$|capability\/builder-methods\.ts$/;
const mentions = (file: string, leaf: string): boolean =>
  readFileSync(file, "utf8").toLowerCase().includes(leaf.toLowerCase());

describe("config key census", () => {
  const paths = configKeyPaths();

  it("enumerates the schema (sanity: nested keys are found)", () => {
    expect(paths).toContain("name");
    expect(paths).toContain("reasoning.harness.repetitionBackstop.maxCalls");
    expect(paths).toContain("gateway.crons[].schedule");
    expect(paths.length).toBeGreaterThan(400);
  });

  it("every config key is classified (a new key with no row fails here)", () => {
    const missing = paths.filter((p) => !(p in CONFIG_KEY_PROOF) && !(p in SILENT_KEYS));
    expect(missing).toEqual([]);
  });

  it("no stale rows for removed keys", () => {
    const live = new Set(paths);
    expect(Object.keys(CONFIG_KEY_PROOF).filter((k) => !live.has(k))).toEqual([]);
    expect(Object.keys(SILENT_KEYS).filter((k) => !live.has(k))).toEqual([]);
  });

  it("no key is both classified and silent", () => {
    expect(Object.keys(SILENT_KEYS).filter((k) => k in CONFIG_KEY_PROOF)).toEqual([]);
  });

  it("the silent list only shrinks", () => {
    expect(Object.keys(SILENT_KEYS).length).toBeLessThanOrEqual(SILENT_CEILING);
  });

  it("every silent row names the declaring file and a reason", () => {
    for (const [key, row] of Object.entries(SILENT_KEYS)) {
      const file = join(REPO_ROOT, row.declaredIn);
      expect(existsSync(file), `${key}: ${row.declaredIn}`).toBe(true);
      expect(mentions(file, leafOf(key)), `${key} not declared in ${row.declaredIn}`).toBe(true);
      expect(row.note.length, key).toBeGreaterThan(20);
    }
  });

  it("every silent key declared in runtime is marked @deprecated where it is declared", () => {
    const unmarked: string[] = [];
    for (const [key, row] of Object.entries(SILENT_KEYS)) {
      if (!row.declaredIn.startsWith(`${R}/`)) continue;
      const lines = readFileSync(join(REPO_ROOT, row.declaredIn), "utf8").split("\n");
      const decl = new RegExp(`^\\s*${leafOf(key)}:`);
      const marked = lines.some((l, i) => decl.test(l) && /@deprecated/.test(`${lines[i - 1] ?? ""}${l}`));
      if (!marked) unmarked.push(key);
    }
    expect(unmarked).toEqual([]);
  });

  it("every WIRED row names an existing non-schema reader that mentions the key", () => {
    const bad: string[] = [];
    for (const [key, proof] of Object.entries(CONFIG_KEY_PROOF)) {
      if (proof.status !== "WIRED") continue;
      const file = join(REPO_ROOT, proof.reader);
      if (SCHEMA_FILES.test(proof.reader) || WRITE_ONLY_HOPS.test(proof.reader) || !existsSync(file) || !mentions(file, proof.as ?? leafOf(key))) {
        bad.push(`${key} -> ${proof.reader}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("every PROVEN row names an existing test that mentions the key or its wither", () => {
    const bad: string[] = [];
    for (const [key, proof] of Object.entries(CONFIG_KEY_PROOF)) {
      if (proof.status !== "PROVEN") continue;
      const file = join(import.meta.dir, proof.test);
      const token = proof.via ? `${proof.via}(` : leafOf(key);
      if (!existsSync(file) || !readFileSync(file, "utf8").includes(token)) bad.push(`${key} -> ${proof.test}`);
    }
    expect(bad).toEqual([]);
  });

  it("every PROVEN-via row maps onto that builder call (config-calls.ts)", () => {
    const bad: string[] = [];
    for (const [key, proof] of Object.entries(CONFIG_KEY_PROOF)) {
      if (proof.status !== "PROVEN" || !proof.via) continue;
      const { config } = configWith(key, 0);
      if (!callsFor(config, key).some((c) => c.method === proof.via)) bad.push(`${key} -/-> ${proof.via}`);
    }
    expect(bad).toEqual([]);
  });

  it("UNOBSERVABLE and INFRA rows carry a reason", () => {
    for (const [key, proof] of Object.entries(CONFIG_KEY_PROOF)) {
      if (proof.status === "INFRA" || proof.status === "UNOBSERVABLE-DETERMINISTIC") {
        expect(proof.reason.length, key).toBeGreaterThan(20);
      }
    }
  });

  it("first hop: changing any setting's value changes the builder calls", () => {
    const dropped: string[] = [];
    for (const path of paths) {
      if (!firstHopApplies(path)) continue;
      const a = configWith(path, 0);
      const b = configWith(path, 1);
      if (!a.varied || !b.varied) continue;
      const ja = JSON.stringify(callsFor(a.config, path));
      const jb = JSON.stringify(callsFor(b.config, path));
      if (ja === jb) dropped.push(path);
    }
    expect(dropped).toEqual([]);
  });
});
