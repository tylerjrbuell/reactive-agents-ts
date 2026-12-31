/**
 * The agent config a `POST /api/chat/sessions` body names, as the stored session
 * config: each field the body sets, normalised for chat. Pure; the route adds the
 * provider default and, for a bound session, layers this over the saved agent's config.
 */
import type { Static } from "elysia";
import { parseCortexSkillsConfig } from "../services/cortex-agent-config.js";
import { chatConfigFromSavedAgent, type SavedAgentLookup } from "../services/chat-agent-binding.js";
import { DEFAULT_CORTEX_PREFERENCES } from "../services/preferences.js";
import { resolveRunDefaults, type ResolvedRunDefaults, type RunDefaultsRequest } from "../services/run-defaults.js";
import type { ChatSessionConfigBody } from "./chat.js";

type ChatSessionBody = Static<typeof ChatSessionConfigBody>;

/** Resolves the saved Settings defaults for one start (`services/run-defaults.ts`). */
export type RunDefaultsResolver = (request: RunDefaultsRequest) => ResolvedRunDefaults;

/** The config a new session starts with, or why it cannot be created. */
export type ChatSessionStart =
  | { readonly ok: true; readonly config: Record<string, unknown> }
  | { readonly ok: false; readonly status: 404 | 422; readonly error: string };

/**
 * The starting config for `POST /api/chat/sessions`. A body naming a saved `agentId` starts
 * from that agent's saved config with the body's own fields as chat overrides and binds the
 * session to the agent; any other body is a plain chat whose provider and model the body names or
 * `runDefaults` supplies (the saved Settings defaults, `services/run-defaults.ts`).
 */
export function startChatSession(
  body: ChatSessionBody,
  lookup: SavedAgentLookup | undefined,
  runDefaults: RunDefaultsResolver = (request) => resolveRunDefaults(DEFAULT_CORTEX_PREFERENCES, request),
): ChatSessionStart {
  const own = chatSessionConfigOfBody(body);
  if (!body.agentId) {
    const d = runDefaults({ provider: body.provider, model: body.model, toolPosture: body.toolPosture });
    // Inherit preferences.defaultToolPosture whenever toolPosture is omitted on POST /api/chat/sessions
    // (including when terminalTools: true is passed), unless explicit legacy tool selection disables/pins tools.
    const legacyExplicitTools =
      body.enableTools === false ||
      (Array.isArray(body.tools) && body.tools.length > 0) ||
      (Array.isArray(body.mcpServerIds) && body.mcpServerIds.length > 0) ||
      (Array.isArray(body.agentTools) && body.agentTools.length > 0) ||
      (typeof body.additionalToolNames === "string" && body.additionalToolNames.trim() !== "");
    return {
      ok: true,
      config: {
        provider: d.provider,
        ...(d.model !== undefined ? { model: d.model } : {}),
        ...(body.toolPosture === undefined && !legacyExplicitTools ? { toolPosture: d.toolPosture } : {}),
        ...own,
      },
    };
  }
  const saved = lookup?.(body.agentId) ?? null;
  if (!saved) return { ok: false, status: 404, error: `Agent ${body.agentId} not found` };
  const config = chatConfigFromSavedAgent(saved, own);
  return config ? { ok: true, config } : { ok: false, status: 422, error: `Agent ${body.agentId} has an unreadable saved config` };
}

/** The stored session config for the fields `body` sets (provider unset stays unset). */
export function chatSessionConfigOfBody(body: ChatSessionBody): Record<string, unknown> {
  return {
    ...(body.provider !== undefined ? { provider: body.provider } : {}),
    ...(body.model ? { model: body.model } : {}),
    ...(body.systemPrompt ? { systemPrompt: body.systemPrompt } : {}),
    ...(body.temperature != null ? { temperature: body.temperature } : {}),
    ...(body.maxTokens ? { maxTokens: body.maxTokens } : {}),
    ...(body.tools?.length ? { tools: body.tools } : {}),
    ...(body.runId !== undefined && body.runId !== "" ? { runId: body.runId } : {}),
    ...(body.enableTools !== undefined ? { enableTools: body.enableTools } : {}),
    ...(body.streamReasoningSteps === true ? { streamReasoningSteps: true } : {}),
    ...(body.autoName === false ? { autoName: false } : {}),
    ...(body.environmentUpdates === false ? { environmentUpdates: false } : {}),
    ...(body.traceRuns === false ? { traceRuns: false } : {}),
    ...(body.maxIterations != null && body.maxIterations > 0 ? { maxIterations: body.maxIterations } : {}),
    ...(typeof body.strategy === "string" && body.strategy.trim() !== "" ? { strategy: body.strategy.trim() } : {}),
    ...(body.strategySwitching != null ? { strategySwitching: body.strategySwitching } : {}),
    ...(body.runtimeVerification != null ? { runtimeVerification: body.runtimeVerification } : {}),
    ...(body.budget ? { budget: body.budget } : {}),
    ...(body.grounding ? { grounding: body.grounding } : {}),
    ...(body.fabricationGuard ? { fabricationGuard: body.fabricationGuard } : {}),
    ...(body.judgment ? { judgment: body.judgment } : {}),
    ...(body.modelRouting ? { modelRouting: body.modelRouting } : {}),
    ...(body.outputSchema ? { outputSchema: body.outputSchema } : {}),
    ...(body.outputSchemaOnParseFail ? { outputSchemaOnParseFail: body.outputSchemaOnParseFail } : {}),
    ...(body.harness ? { harness: body.harness } : {}),
    ...(body.documents ? { documents: body.documents } : {}),
    ...(body.auditRationale != null ? { auditRationale: body.auditRationale } : {}),
    ...(body.verificationStep ? { verificationStep: body.verificationStep } : {}),
    ...(body.contextSynthesis ? { contextSynthesis: body.contextSynthesis } : {}),
    ...(body.guardrails ? { guardrails: body.guardrails } : {}),
    ...(body.persona ? { persona: body.persona } : {}),
    ...(typeof body.terminalShellAdditionalCommands === "string" && body.terminalShellAdditionalCommands.trim() !== ""
      ? { terminalShellAdditionalCommands: body.terminalShellAdditionalCommands.trim() }
      : {}),
    ...(typeof body.terminalShellAllowedCommands === "string" && body.terminalShellAllowedCommands.trim() !== ""
      ? { terminalShellAllowedCommands: body.terminalShellAllowedCommands.trim() }
      : {}),
    ...(body.mcpServerIds?.length ? { mcpServerIds: body.mcpServerIds } : {}),
    ...(body.agentTools?.length ? { agentTools: body.agentTools } : {}),
    ...(body.dynamicSubAgents ? { dynamicSubAgents: body.dynamicSubAgents } : {}),
    ...(body.additionalToolNames ? { additionalToolNames: body.additionalToolNames } : {}),
    ...(body.terminalTools === true ? { terminalTools: true } : {}),
    ...(() => {
      const skills = parseCortexSkillsConfig(body.skills);
      return skills ? { skills } : {};
    })(),
    ...(typeof body.numCtx === "number" && body.numCtx > 0 ? { numCtx: body.numCtx } : {}),
    ...(typeof body.thinking === "boolean" ? { thinking: body.thinking } : {}),
    ...(typeof body.minIterations === "number" && body.minIterations > 0 ? { minIterations: body.minIterations } : {}),
    ...(body.memory ? { memory: body.memory } : {}),
    ...(body.metaTools ? { metaTools: body.metaTools } : {}),
    ...(body.observability ? { observability: body.observability } : {}),
    ...(body.fallbacks ? { fallbacks: body.fallbacks } : {}),
    ...(body.observabilityVerbosity ? { observabilityVerbosity: body.observabilityVerbosity } : {}),
    ...(body.taskContext && Object.keys(body.taskContext).length > 0 ? { taskContext: body.taskContext } : {}),
    ...(body.agentControl === true ? { agentControl: true } : {}),
    ...(body.agentControlGroups ? { agentControlGroups: body.agentControlGroups } : {}),
    ...(body.agentControlAutoApply ? { agentControlAutoApply: body.agentControlAutoApply } : {}),
    ...(body.healthCheck === true ? { healthCheck: true } : {}),
    ...(typeof body.timeout === "number" && body.timeout > 0 ? { timeout: body.timeout } : {}),
    ...(body.retryPolicy?.enabled === true ? { retryPolicy: body.retryPolicy } : {}),
    ...(body.terminalShellOptions ? { terminalShellOptions: body.terminalShellOptions } : {}),
    ...(body.workspace ? { workspace: body.workspace } : {}),
    ...(body.additionalRoots?.length ? { additionalRoots: body.additionalRoots } : {}),
    ...(body.rawConfig && Object.keys(body.rawConfig).length > 0 ? { rawConfig: body.rawConfig } : {}),
    ...(body.durableRuns?.enabled !== undefined ? { durableRuns: body.durableRuns } : {}),
    // normalizeCortexAgentConfig moves a legacy durableRuns gate here.
    ...(body.approvalPolicy ? { approvalPolicy: body.approvalPolicy } : {}),
    ...(body.askBeforeRiskyTools === false ? { askBeforeRiskyTools: false } : {}),
    ...(body.toolPosture ? { toolPosture: body.toolPosture } : {}),
  };
}
