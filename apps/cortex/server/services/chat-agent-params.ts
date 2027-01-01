/**
 * Desk chat agent parameter wiring — single source of truth for building
 * `BuildCortexAgentParams` for both non-stream and SSE chat sessions.
 */
import type { TestTurn } from "@reactive-agents/llm-provider";
import { getCapabilityManifest } from "@reactive-agents/runtime";
import type { CortexDb } from "../db/toolset-queries.js";
import { getChatSession } from "../db/chat-queries.js";
import {
  mergeCortexAllowedTools,
  coerceTaskContextRecord,
  parseCortexSkillsConfig,
  parseDocumentSpecs,
  CORTEX_DEFAULT_MAX_ITERATIONS,
} from "./cortex-agent-config.js";
import { chatToolLayerParams } from "./chat-tool-layer.js";
import { parseCortexJudgmentConfig } from "./cortex-judgment.js";
import { parseCortexPersona, personaToConfig } from "./cortex-persona.js";
import { migrateChatSkillsConfig, skillRootOf } from "./workspace-skills.js";
import { traceDirs } from "./run-trace-file.js";
import type { BuildCortexAgentParams } from "./build-cortex-agent.js";
import { buildRunTaskContext } from "./chat-run-context.js";
import { chatPostureParams, chatToolParams, resolveEnableTools } from "./chat-tool-params.js";
import { isLongHorizonConfig } from "./posture-tool-surface.js";
import { resolveEffectiveToolDisclosure } from "./tool-posture.js";
import { chatMetaTools } from "./chat-meta-tools.js";
import {
  type CortexTurnPinState,
  composeChatControlExtensions,
  isOrchestratorHomeChat,
  resolveChatCortexSkills,
} from "./cortex-chat-extensions.js";
import { CORTEX_SKILL_NAME } from "../ops/cortex-chat-tool.js";
import type { CortexOpDeps } from "../ops/types.js";
import type { McpLazyTurnState } from "./mcp-lazy-loader.js";
import type { SessionControlPort } from "./chat-proposal-service.js";
import { effectiveDurableRuns } from "./durable-default.js";
import { withSettingsVerifyCommand } from "./verify-command.js";
import { settingsFastOllamaModel } from "./cortex-judgment-layer.js";

/**
 * Strategy names + aliases the framework registers (capability manifest), so a new strategy
 * or alias (e.g. `rewoo`) is accepted in chat without a Cortex edit. An unknown name falls
 * back to the default rather than failing the build.
 */
const VALID_REASONING_STRATEGIES: ReadonlySet<string> = new Set(
  getCapabilityManifest().strategies.flatMap((s) => [s.name, ...(s.aliases ?? [])]),
);

/** Iteration cap for a tool-using chat turn when the session sets none (mirrors CORTEX_DEFAULT_MAX_ITERATIONS). */
export const CHAT_DEFAULT_MAX_ITERATIONS = CORTEX_DEFAULT_MAX_ITERATIONS;

const DEFAULT_TOOL_CHAT_PERSONA: NonNullable<BuildCortexAgentParams["persona"]> = {
  enabled: true,
  role: "Tool-first problem solver",
  tone: "technical",
  instructions:
    "Think step-by-step, then call tools immediately when needed. Avoid repeating the same thought without acting. Prefer clear tool calls with exact schema parameter names.",
  responseStyle: "structured",
};

/** Context required to assemble `BuildCortexAgentParams` for a chat session. */
export interface BuildChatAgentParamsContext {
  readonly db: CortexDb;
  readonly sessionId: string;
  readonly agentConfig: Record<string, unknown>;
  readonly stableAgentId: string | undefined;
  readonly cortexTurnPins: CortexTurnPinState;
  readonly mcpLazy: McpLazyTurnState;
  readonly sessionControl: SessionControlPort | undefined;
  readonly cortexOps: CortexOpDeps | undefined;
  readonly onLazyMcpLoaded: () => void;
  readonly hydrateMcpServer?: ((serverId: string) => Promise<import("./mcp-lazy-loader.js").HydrateMcpServerResult>) | undefined;
  readonly onMcpHydrationStatus?: ((serverId: string, status: "pending" | "mounted" | "failed", error?: string) => void) | undefined;
  readonly mcpLiveStatus?: import("./mcp-lazy-loader.js").LazyMcpLiveStatus | undefined;
  /** Optional turn prompt used for Turn-0 intent promotions (e.g. `http-get` on URL/HTTP fetch intent). */
  readonly prompt?: string | undefined;
}

/**
 * Single source of truth for desk chat agent wiring (non-stream and SSE).
 * Keeps run-linked `taskContext` (`buildRunTaskContext`) aligned with `chatStream`.
 */
export function buildChatAgentParams(ctx: BuildChatAgentParamsContext): BuildCortexAgentParams {
  const {
    db,
    sessionId,
    agentConfig,
    stableAgentId,
    cortexTurnPins,
    mcpLazy,
    sessionControl,
    cortexOps,
    onLazyMcpLoaded,
    hydrateMcpServer,
    onMcpHydrationStatus,
    mcpLiveStatus,
    prompt,
  } = ctx;

  const provider = (agentConfig.provider as string | undefined) ?? "test";
  const hasCortexPin = cortexTurnPins.hasCortexPin(sessionId);
  const posture = chatPostureParams(agentConfig, db, {
    activeMcpServerIds: mcpLazy.loadedIds(sessionId, db),
    ...(prompt !== undefined ? { prompt } : {}),
  });
  // `discover-tools` is registered under `discover` and `auto` (when unloaded lazy MCP servers exist).
  const effectiveDisclosure = resolveEffectiveToolDisclosure(
    agentConfig.rawConfig && typeof agentConfig.rawConfig === "object" && !Array.isArray(agentConfig.rawConfig)
      ? (agentConfig.rawConfig as Record<string, unknown>)
      : undefined,
    posture.disclosure,
  );
  const control = composeChatControlExtensions({
    sessionId,
    agentControl: agentConfig.agentControl === true,
    pinState: cortexTurnPins,
    sessionControl,
    cortexOps,
    lazyMcp: {
      db,
      state: mcpLazy,
      agentConfig,
      toolDiscovery:
        effectiveDisclosure === "discover" ||
        effectiveDisclosure === "auto" ||
        effectiveDisclosure === undefined,
      onLoaded: onLazyMcpLoaded,
      ...(hydrateMcpServer ? { hydrateServer: hydrateMcpServer } : {}),
      ...(onMcpHydrationStatus ? { onHydrationStatus: onMcpHydrationStatus } : {}),
      ...(mcpLiveStatus ? { liveStatus: mcpLiveStatus } : {}),
    },
  });
  const orchestratorHome = isOrchestratorHomeChat(agentConfig);
  const enableTools =
    (hasCortexPin && cortexOps !== undefined) ||
    (orchestratorHome && cortexOps !== undefined) ||
    resolveEnableTools(agentConfig);

  const rawStrategy = typeof agentConfig.strategy === "string" ? agentConfig.strategy.trim() : "";
  const configuredStrategy =
    rawStrategy.length > 0 && VALID_REASONING_STRATEGIES.has(rawStrategy)
      ? rawStrategy
      : undefined;
  // Defaults mirror the UI's `defaultConfig()` (reactive, no verification pass,
  // no strategy switching): a chat turn must run what the config panel shows,
  // not a heavier stack. plan-execute-reflect + reflect + semantic verification
  // turned a one-tool question into a plan call, a judge pass and a verifier.
  const effectiveStrategy = enableTools ? configuredStrategy ?? "reactive" : configuredStrategy;

  const strategySwitchingExplicit =
    typeof agentConfig.strategySwitching === "boolean" ? agentConfig.strategySwitching : undefined;
  const runtimeVerificationExplicit =
    typeof agentConfig.runtimeVerification === "boolean" ? agentConfig.runtimeVerification : undefined;
  const verificationStepRaw =
    agentConfig.verificationStep === "reflect" || agentConfig.verificationStep === "none"
      ? (agentConfig.verificationStep as "reflect" | "none")
      : undefined;
  const effectiveVerificationStep = verificationStepRaw;

  // A configured persona is used when on and non-empty; none configured gets the tool-chat default.
  const chatPersona = parseCortexPersona(agentConfig.persona);
  const persona = chatPersona
    ? (personaToConfig(chatPersona) ? chatPersona : undefined)
    : enableTools ? { ...DEFAULT_TOOL_CHAT_PERSONA } : undefined;

  const contextSynthesisRaw = typeof agentConfig.contextSynthesis === "string"
    ? agentConfig.contextSynthesis.trim()
    : "";
  const contextSynthesis =
    contextSynthesisRaw === "auto" ||
    contextSynthesisRaw === "template" ||
    contextSynthesisRaw === "llm" ||
    contextSynthesisRaw === "none"
      ? contextSynthesisRaw
      : undefined;

  const guardrailsRaw =
    agentConfig.guardrails && typeof agentConfig.guardrails === "object" && !Array.isArray(agentConfig.guardrails)
      ? (agentConfig.guardrails as Record<string, unknown>)
      : undefined;
  const guardrails =
    guardrailsRaw && guardrailsRaw.enabled === true
      ? {
          enabled: true,
          ...(typeof guardrailsRaw.injection === "boolean" ? { injection: guardrailsRaw.injection } : {}),
          ...(typeof guardrailsRaw.pii === "boolean" ? { pii: guardrailsRaw.pii } : {}),
          ...(typeof guardrailsRaw.toxicity === "boolean" ? { toxicity: guardrailsRaw.toxicity } : {}),
          ...(Array.isArray(guardrailsRaw.customBlocklist) && guardrailsRaw.customBlocklist.length > 0
            ? { customBlocklist: guardrailsRaw.customBlocklist.filter((x): x is string => typeof x === "string") }
            : {}),
          ...(typeof guardrailsRaw.injectionThreshold === "number"
            ? { injectionThreshold: guardrailsRaw.injectionThreshold }
            : {}),
          ...(typeof guardrailsRaw.piiThreshold === "number"
            ? { piiThreshold: guardrailsRaw.piiThreshold }
            : {}),
          ...(typeof guardrailsRaw.toxicityThreshold === "number"
            ? { toxicityThreshold: guardrailsRaw.toxicityThreshold }
            : {}),
        }
      : undefined;

  const runId =
    typeof agentConfig.runId === "string" && agentConfig.runId.trim().length > 0
      ? agentConfig.runId.trim()
      : undefined;

  const taskContext: Record<string, string> = {};
  if (runId) {
    const runCtx = buildRunTaskContext(db, runId);
    if (runCtx) Object.assign(taskContext, runCtx);
  }
  const userCtx = coerceTaskContextRecord(agentConfig.taskContext);
  if (userCtx) Object.assign(taskContext, userCtx);

  const mergedTools = enableTools ? mergeCortexAllowedTools(posture.mergedTools, undefined, {}) : [];

  const addl =
    typeof agentConfig.terminalShellAdditionalCommands === "string"
      ? agentConfig.terminalShellAdditionalCommands.trim()
      : "";
  const allowOnly =
    typeof agentConfig.terminalShellAllowedCommands === "string"
      ? agentConfig.terminalShellAllowedCommands.trim()
      : "";

  const rawScenario = agentConfig.testScenario;
  const customTestScenario =
    Array.isArray(rawScenario) && rawScenario.length > 0 ? (rawScenario as TestTurn[]) : undefined;

  const toolParams = chatToolParams(agentConfig, enableTools, posture.mcpConfigs);

  // Chat history already carries the conversation, and recalled cross-run memory
  // can override fresh tool use with stale conclusions — so memory is opt-in per chat.
  const memoryRaw =
    agentConfig.memory && typeof agentConfig.memory === "object" && !Array.isArray(agentConfig.memory)
      ? (agentConfig.memory as { working?: boolean; episodic?: boolean; semantic?: boolean })
      : undefined;
  const memory = memoryRaw
    ? {
        working: memoryRaw.working === true,
        episodic: memoryRaw.episodic === true,
        semantic: memoryRaw.semantic === true,
      }
    : { working: false, episodic: false, semantic: false };

  // Plan mode and longHorizon add the `todo` meta-tool so the model records its plan (chat-meta-tools.ts).
  const longHorizon = isLongHorizonConfig(agentConfig);
  const metaTools = chatMetaTools(agentConfig.metaTools, getChatSession(db, sessionId)?.mode ?? "execute", enableTools, longHorizon);
  const observability =
    agentConfig.observability && typeof agentConfig.observability === "object" && !Array.isArray(agentConfig.observability)
      ? (agentConfig.observability as BuildCortexAgentParams["observability"])
      : undefined;
  const fallbacks =
    agentConfig.fallbacks && typeof agentConfig.fallbacks === "object" && !Array.isArray(agentConfig.fallbacks)
      ? (agentConfig.fallbacks as BuildCortexAgentParams["fallbacks"])
      : undefined;
  const retryPolicy =
    agentConfig.retryPolicy && typeof agentConfig.retryPolicy === "object" && !Array.isArray(agentConfig.retryPolicy)
      ? (agentConfig.retryPolicy as BuildCortexAgentParams["retryPolicy"])
      : undefined;
  const observabilityVerbosity =
    agentConfig.observabilityVerbosity === "off" ||
    agentConfig.observabilityVerbosity === "minimal" ||
    agentConfig.observabilityVerbosity === "normal" ||
    agentConfig.observabilityVerbosity === "verbose"
      ? agentConfig.observabilityVerbosity
      : undefined;

  const skills = resolveChatCortexSkills(
    migrateChatSkillsConfig(parseCortexSkillsConfig(agentConfig.skills), { root: skillRootOf(agentConfig) }),
    {
      // Only attach the bundled `cortex` skill path on Turn 0 when cortex is explicitly
      // pinned/elevated (longHorizon, orchestrator home, `/skill cortex`, or agentControl),
      // so short-horizon chats in empty workspaces omit `activate-skill` when 0 workspace skills exist.
      cortexToolAttached:
        control.cortexToolAttached &&
        (longHorizon || orchestratorHome || hasCortexPin || agentConfig.agentControl === true),
      posture: posture.posture,
      pinCortex: hasCortexPin,
    },
  );

  const budgetRaw =
    agentConfig.budget && typeof agentConfig.budget === "object" && !Array.isArray(agentConfig.budget)
      ? (agentConfig.budget as { tokenLimit?: unknown; costLimit?: unknown })
      : undefined;
  const budgetTokenLimit =
    typeof budgetRaw?.tokenLimit === "number" && (budgetRaw.tokenLimit as number) > 0
      ? (budgetRaw.tokenLimit as number)
      : undefined;
  const budgetCostLimit =
    typeof budgetRaw?.costLimit === "number" && (budgetRaw.costLimit as number) > 0
      ? (budgetRaw.costLimit as number)
      : undefined;
  const budget = budgetTokenLimit !== undefined || budgetCostLimit !== undefined
    ? {
        ...(budgetTokenLimit !== undefined ? { tokenLimit: budgetTokenLimit } : {}),
        ...(budgetCostLimit !== undefined ? { costLimit: budgetCostLimit } : {}),
      }
    : undefined;

  const groundingRaw =
    agentConfig.grounding && typeof agentConfig.grounding === "object" && !Array.isArray(agentConfig.grounding)
      ? (agentConfig.grounding as { mode?: unknown; tolerance?: unknown })
      : undefined;
  const groundingMode = groundingRaw?.mode === "warn" || groundingRaw?.mode === "block" ? groundingRaw.mode : undefined;
  const grounding = groundingMode
    ? { mode: groundingMode, ...(typeof groundingRaw?.tolerance === "number" ? { tolerance: groundingRaw.tolerance as number } : {}) }
    : undefined;

  const fabricationGuard =
    agentConfig.fabricationGuard === "off" || agentConfig.fabricationGuard === "warn" || agentConfig.fabricationGuard === "block"
      ? (agentConfig.fabricationGuard as "off" | "warn" | "block")
      : undefined;

  const modelRoutingRaw =
    agentConfig.modelRouting && typeof agentConfig.modelRouting === "object" && !Array.isArray(agentConfig.modelRouting)
      ? (agentConfig.modelRouting as { enabled?: unknown; minTier?: unknown; tierModels?: unknown })
      : undefined;
  const modelRouting = modelRoutingRaw?.enabled === true
    ? {
        enabled: true,
        ...(typeof modelRoutingRaw.minTier === "string" ? { minTier: modelRoutingRaw.minTier as "haiku" | "sonnet" | "opus" } : {}),
        ...(modelRoutingRaw.tierModels && typeof modelRoutingRaw.tierModels === "object"
          ? { tierModels: modelRoutingRaw.tierModels as Partial<Record<"haiku" | "sonnet" | "opus", string>> }
          : {}),
      }
    : undefined;

  const outputSchema =
    agentConfig.outputSchema && typeof agentConfig.outputSchema === "object" && !Array.isArray(agentConfig.outputSchema)
      ? (agentConfig.outputSchema as Record<string, unknown>)
      : undefined;

  const harnessOwn =
    agentConfig.harness && typeof agentConfig.harness === "object" && !Array.isArray(agentConfig.harness)
      ? (agentConfig.harness as Record<string, unknown>)
      : undefined;
  // Settings' verify command runs at the exit gate through the shell, so only a tool chat gets it.
  const harness = enableTools ? withSettingsVerifyCommand(db, harnessOwn) : harnessOwn;
  const fastOllamaModel = settingsFastOllamaModel(db);

  const documents = parseDocumentSpecs(agentConfig.documents);

  const auditRationale = agentConfig.auditRationale === true ? true : undefined;
  const judgment = parseCortexJudgmentConfig(agentConfig.judgment);

  // Same keys the Lab run path forwards (runner-service): generic framework overrides and
  // durable execution / approval gate. Both arrive already normalised (normalizeCortexAgentConfig).
  const rawConfig =
    agentConfig.rawConfig && typeof agentConfig.rawConfig === "object" && !Array.isArray(agentConfig.rawConfig)
      ? (agentConfig.rawConfig as Record<string, unknown>)
      : undefined;
  // Durable runs are on unless the person turned them off (durable-default.ts), so Stop / Pause / a crash
  // leave a run Continue can resume. A tools-off chat has no tool calls to resume, so it builds none.
  const durableRuns = effectiveDurableRuns(agentConfig, { eligible: enableTools });
  // The approval gate guards tool calls: a tools-off chat calls none, so it gets none.
  const approvalPolicy = posture.approvalPolicy;
  const toolPolicy = posture.toolPolicy;
  // Workspace, extra directories and shell options are tool-layer settings: none for a tools-off chat.
  const toolLayer = chatToolLayerParams(agentConfig, enableTools);

  return {
    agentName: `chat-${sessionId.slice(0, 8)}`,
    provider,
    ...(stableAgentId ? { agentId: stableAgentId } : {}),
    memory,
    streaming: true,
    // Framework JSONL tracer so every chat turn has a real run trace (opt out: `traceRuns: false`).
    tracing: agentConfig.traceRuns === false ? false : { dir: traceDirs()[0]! },
    ...(typeof agentConfig.model === "string" && agentConfig.model.trim()
      ? { model: agentConfig.model.trim() }
      : {}),
    ...(() => {
      const base = typeof agentConfig.systemPrompt === "string" ? agentConfig.systemPrompt.trim() : "";
      const sp = control.systemLines.length > 0 ? [base, ...control.systemLines].filter(Boolean).join("\n\n") : base;
      return sp ? { systemPrompt: sp } : {};
    })(),
    ...(control.extraTools.length > 0 ? { extraTools: control.extraTools } : {}),
    ...(control.availableLazyServers ? { availableLazyServers: control.availableLazyServers } : {}),
    ...(typeof agentConfig.temperature === "number" ? { temperature: agentConfig.temperature } : {}),
    ...(typeof agentConfig.maxTokens === "number" && agentConfig.maxTokens > 0
      ? { maxTokens: agentConfig.maxTokens }
      : {}),
    ...(typeof agentConfig.numCtx === "number" && agentConfig.numCtx > 0
      ? { numCtx: agentConfig.numCtx }
      : {}),
    ...(typeof agentConfig.thinking === "boolean" ? { thinking: agentConfig.thinking } : {}),
    ...(enableTools ? { tools: mergedTools } : {}),
    // Strategy and iteration cap are reasoning settings, not tool settings: a tools-off
    // chat honours a configured value like the Lab and gateway paths do.
    ...(effectiveStrategy ? { strategy: effectiveStrategy } : {}),
    // Unified default when unset on a tool chat; explicit values (and rawConfig.execution.maxIterations)
    // always win. A tools-off chat with no value defers to cortexParamsToAgentConfig (which also applies
    // CORTEX_DEFAULT_MAX_ITERATIONS unless rawConfig sets one).
    ...(typeof agentConfig.maxIterations === "number" && agentConfig.maxIterations > 0
      ? { maxIterations: agentConfig.maxIterations }
      : enableTools
        ? { maxIterations: CHAT_DEFAULT_MAX_ITERATIONS }
        : {}),
    ...toolParams,
    ...(effectiveVerificationStep ? { verificationStep: effectiveVerificationStep } : {}),
    ...(strategySwitchingExplicit === true ? { strategySwitching: true } : {}),
    ...(runtimeVerificationExplicit === true ? { runtimeVerification: true } : {}),
    ...(contextSynthesis ? { contextSynthesis } : {}),
    ...(guardrails ? { guardrails } : {}),
    ...(persona ? { persona } : {}),
    ...(metaTools ? { metaTools } : {}),
    ...(observability ? { observability } : {}),
    ...(fallbacks ? { fallbacks } : {}),
    ...(retryPolicy ? { retryPolicy } : {}),
    ...(observabilityVerbosity ? { observabilityVerbosity } : {}),
    skills,
    ...(() => {
      const rawPins = cortexTurnPins.builtinPins(sessionId);
      const filteredPins =
        posture.posture === "read-only"
          ? rawPins.filter((s) => s.toLowerCase() !== CORTEX_SKILL_NAME)
          : rawPins;
      return filteredPins.length > 0 ? { builtinSkillPins: filteredPins } : {};
    })(),
    ...(budget ? { budget } : {}),
    ...(grounding ? { grounding } : {}),
    ...(fabricationGuard ? { fabricationGuard } : {}),
    ...(modelRouting ? { modelRouting } : {}),
    ...(outputSchema ? { outputSchema } : {}),
    ...(outputSchema && (agentConfig.outputSchemaOnParseFail === "degrade" || agentConfig.outputSchemaOnParseFail === "throw")
      ? { outputSchemaOnParseFail: agentConfig.outputSchemaOnParseFail }
      : {}),
    ...(harness ? { harness } : {}),
    ...(documents ? { documents } : {}),
    ...(auditRationale ? { auditRationale: true } : {}),
    ...(judgment ? { judgment } : {}),
    // A chat is interactive: the agent may ask a question mid-turn and the turn waits for the
    // answer inline (live `request_user_input`). Cortex default; `rawConfig.userInteraction: false`
    // (Lab Execution · "Ask me questions") turns it off, `{ timeoutMs }` bounds the wait.
    // An explicit user/session `rawConfig.tools.disclosure` or `rawConfig.tools.focusedTools`
    // overrides the posture default instead of being overwritten unconditionally.
    rawConfig: (() => {
      const rawTools =
        rawConfig?.tools && typeof rawConfig.tools === "object" && !Array.isArray(rawConfig.tools)
          ? (rawConfig.tools as Record<string, unknown>)
          : undefined;
      const effectiveDisclosure = resolveEffectiveToolDisclosure(rawConfig, posture.disclosure);
      const effectiveFocusedTools =
        rawTools?.focusedTools !== undefined ? rawTools.focusedTools : posture.focusedTools;
      return {
        userInteraction: true,
        ...rawConfig,
        ...(longHorizon && rawConfig?.horizonProfile === undefined ? { horizonProfile: "long" } : {}),
        ...(effectiveDisclosure || effectiveFocusedTools
          ? {
              tools: {
                ...(rawTools ?? {}),
                ...(effectiveDisclosure ? { disclosure: effectiveDisclosure } : {}),
                ...(effectiveFocusedTools ? { focusedTools: effectiveFocusedTools } : {}),
              },
            }
          : {}),
      };
    })(),
    ...(durableRuns ? { durableRuns } : {}),
    ...(fastOllamaModel !== undefined ? { fastOllamaModel } : {}),
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(toolPolicy ? { toolPolicy } : {}),
    ...toolLayer,
    ...(typeof agentConfig.minIterations === "number" && agentConfig.minIterations > 0
      ? { minIterations: agentConfig.minIterations }
      : {}),
    ...(agentConfig.healthCheck === true ? { healthCheck: true as const } : {}),
    ...(typeof agentConfig.timeout === "number" && agentConfig.timeout > 0
      ? { timeout: agentConfig.timeout }
      : {}),
    // Host shell is a tool: a tools-off chat must never get shell-execute (or a tool layer).
    ...(enableTools && agentConfig.terminalTools === true ? { terminalTools: true as const } : {}),
    // Read-only posture: its shell is the read-only preset (a command runs only when proven to read).
    ...(enableTools && posture.shellReadOnly ? { terminalShellReadOnly: true as const } : {}),
    // Forward shell CLI config whenever tools are on and the session stored values — do not
    // gate on `shellInToolPick` alone so `buildCortexAgent` can still apply `terminalShell*`
    // when `hasShellTerminalConfig` forces `shellRequested` (see build-cortex-agent).
    ...(enableTools && addl.length > 0 ? { terminalShellAdditionalCommands: addl } : {}),
    ...(enableTools && allowOnly.length > 0 ? { terminalShellAllowedCommands: allowOnly } : {}),
    ...(Object.keys(taskContext).length > 0 ? { taskContext } : {}),
    ...(customTestScenario && provider === "test"
      ? { testScenario: customTestScenario }
      : provider === "test"
        ? { testScenario: [{ text: "Cortex chat test reply." }] }
        : {}),
  } as BuildCortexAgentParams;
}
