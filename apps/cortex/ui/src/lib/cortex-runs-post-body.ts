/**
 * JSON body for `POST /api/runs` — shared by Lab builder and Beacon stage store
 * so desk runs match server expectations (including `taskContext` → `withTaskContext`).
 */
import { shellOptionsBody, type AgentConfig } from "./types/agent-config.js";
import { approvalPolicyBody, askBeforeRiskyBody } from "./approval-policy.js";
import { judgmentBodyOf } from "./judgment-config.js";
import { rootsBody } from "./additional-roots.js";

function shellExecuteActive(cfg: AgentConfig): boolean {
  return cfg.terminalTools === true || cfg.tools.includes("shell-execute");
}

/**
 * Parse the structured-output schema → a JSON Schema object, or undefined when blank/invalid.
 * The builder textarea holds JSON text; a saved session config stores the parsed object
 * (server-normalised), so accept both at this boundary like {@link parseDocuments}.
 */
export function parseOutputSchema(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Normalize `documents` to an array. The builder textarea holds a JSON string, but a saved
 * session config stores the already-parsed array; accept both at this boundary.
 */
export function parseDocuments(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || value.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Build the object passed to `JSON.stringify` for Cortex run creation. */
export function cortexRunsPostBody(
  prompt: string,
  cfg: AgentConfig,
  variableValues?: Record<string, string | number>,
): Record<string, unknown> {
  return {
    prompt: prompt.trim(),
    provider: cfg.provider,
    model: cfg.model || undefined,
    tools: cfg.tools,
    strategy: cfg.strategy,
    temperature: cfg.temperature,
    maxIterations: cfg.maxIterations || undefined,
    minIterations: cfg.minIterations || undefined,
    systemPrompt: cfg.systemPrompt || undefined,
    agentName: cfg.agentName || undefined,
    maxTokens: cfg.maxTokens || undefined,
    numCtx: typeof cfg.numCtx === "number" && cfg.numCtx > 0 ? cfg.numCtx : undefined,
    thinking: typeof cfg.thinking === "boolean" ? cfg.thinking : undefined,
    timeout: cfg.timeout || undefined,
    retryPolicy: cfg.retryPolicy.enabled ? cfg.retryPolicy : undefined,
    fallbacks: cfg.fallbacks.enabled ? cfg.fallbacks : undefined,
    // Always sent: the server enables meta-tools when the field is ABSENT, so omitting a disabled
    // config made the "off" toggle impossible (extra tools bloating every prompt).
    metaTools: cfg.metaTools,
    ...(cfg.observability ? { observability: cfg.observability } : {}),
    verificationStep: cfg.verificationStep !== "none" ? cfg.verificationStep : undefined,
    ...(cfg.runtimeVerification ? { runtimeVerification: true as const } : {}),
    ...(cfg.auditRationale ? { auditRationale: true as const } : {}),
    ...(cfg.terminalTools ? { terminalTools: true as const } : {}),
    ...(shellExecuteActive(cfg) && cfg.terminalShellAdditionalCommands.trim() !== ""
      ? { terminalShellAdditionalCommands: cfg.terminalShellAdditionalCommands.trim() }
      : {}),
    ...(shellExecuteActive(cfg) && cfg.terminalShellAllowedCommands.trim() !== ""
      ? { terminalShellAllowedCommands: cfg.terminalShellAllowedCommands.trim() }
      : {}),
    ...(shellExecuteActive(cfg) && shellOptionsBody(cfg.terminalShellOptions)
      ? { terminalShellOptions: shellOptionsBody(cfg.terminalShellOptions) }
      : {}),
    ...((cfg.workspace ?? "").trim() !== "" ? { workspace: cfg.workspace.trim() } : {}),
    ...(rootsBody(cfg.additionalRoots) ? { additionalRoots: rootsBody(cfg.additionalRoots) } : {}),
    ...(cfg.additionalToolNames.trim() !== ""
      ? { additionalToolNames: cfg.additionalToolNames.trim() }
      : {}),
    observabilityVerbosity: cfg.observabilityVerbosity,
    mcpServerIds: cfg.mcpServerIds?.length ? cfg.mcpServerIds : undefined,
    agentTools: cfg.agentTools?.length ? cfg.agentTools : undefined,
    dynamicSubAgents: cfg.dynamicSubAgents?.enabled ? cfg.dynamicSubAgents : undefined,
    ...(Object.keys(cfg.taskContext ?? {}).length > 0 ? { taskContext: cfg.taskContext } : {}),
    ...(cfg.healthCheck ? { healthCheck: true as const } : {}),
    // Pins alone (or `global`) turn skills on too: an activate-only config used to be dropped here.
    ...(cfg.skills?.paths?.length || cfg.skills?.activate?.length || cfg.skills?.global === true || cfg.skills?.workspace === false
      ? {
          skills: {
            paths: cfg.skills.paths ?? [],
            ...(cfg.skills.activate?.length ? { activate: cfg.skills.activate } : {}),
            ...(cfg.skills.global === true ? { global: true } : {}),
            ...(cfg.skills.workspace === false ? { workspace: false } : {}),
          },
        }
      : {}),
    ...(cfg.strategySwitching != null ? { strategySwitching: cfg.strategySwitching } : {}),
    // Reasoning kernel is the default; only send when the user opted into inline-think.
    // Typed structured output — send the parsed JSON Schema when valid, with its parse-fail
    // mode (always explicit, so a chat PATCH back to "degrade" replaces a stored "throw").
    ...(parseOutputSchema(cfg.outputSchema ?? "") !== undefined
      ? {
          outputSchema: parseOutputSchema(cfg.outputSchema ?? ""),
          outputSchemaOnParseFail: cfg.outputSchemaOnParseFail === "throw" ? "throw" : "degrade",
        }
      : {}),
    // Budget caps — send when either limit is set.
    ...(cfg.budget && (cfg.budget.tokenLimit > 0 || cfg.budget.costLimit > 0)
      ? {
          budget: {
            ...(cfg.budget.tokenLimit > 0 ? { tokenLimit: cfg.budget.tokenLimit } : {}),
            ...(cfg.budget.costLimit > 0 ? { costLimit: cfg.budget.costLimit } : {}),
          },
        }
      : {}),
    // Numeric grounding — send when enabled.
    ...(cfg.grounding && cfg.grounding.mode !== "off" ? { grounding: { mode: cfg.grounding.mode } } : {}),
    // Fabrication guard — send an override only when the user picked one; "default" keeps the framework's always-on "block".
    ...(cfg.fabricationGuard && cfg.fabricationGuard.mode !== "default"
      ? { fabricationGuard: cfg.fabricationGuard.mode }
      : {}),
    // Judgment backend — send only while on (the server applies `.withJudgment()`).
    ...(judgmentBodyOf(cfg.judgment) ? { judgment: judgmentBodyOf(cfg.judgment) } : {}),
    // Harness typed control surface — send when valid JSON non-empty.
    ...(cfg.harness && cfg.harness.trim()
      ? (() => {
          try {
            const parsed = JSON.parse(cfg.harness);
            return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { harness: parsed } : {};
          } catch {
            return {};
          }
        })()
      : {}),
    // Cost-aware model routing — send when enabled.
    ...(cfg.modelRouting?.enabled
      ? {
          modelRouting: {
            enabled: true as const,
            ...(cfg.modelRouting.minTier ? { minTier: cfg.modelRouting.minTier } : {}),
            ...(cfg.modelRouting.tierModels ? { tierModels: cfg.modelRouting.tierModels } : {}),
          },
        }
      : {}),
    // RAG documents — textarea string or session-config array; send when non-empty.
    ...(() => {
      const documents = parseDocuments(cfg.documents);
      return documents.length > 0 ? { documents } : {};
    })(),
    // Generic type-introspected framework-config overrides — send when non-empty.
    ...(cfg.rawConfig && typeof cfg.rawConfig === "object" && Object.keys(cfg.rawConfig).length > 0
      ? { rawConfig: cfg.rawConfig }
      : {}),
    // Durable execution (crash-resume): on by default, so an off is sent explicitly (lib/durable-runs.ts).
    durableRuns: { enabled: cfg.durableRuns?.enabled !== false },
    // Approval gate: the framework's top-level approvalPolicy (tools + shell command rules + mode).
    ...(() => {
      const approvalPolicy = approvalPolicyBody(cfg.approvalPolicy);
      return approvalPolicy ? { approvalPolicy } : {};
    })(),
    // Cortex asks before risky tools by default: only the opt-out is sent.
    ...askBeforeRiskyBody(cfg.askBeforeRiskyTools),
    // Tool posture: sent only once chosen (desk, Lab and chat share this body; unset = the checked-tool list).
    ...(cfg.toolPosture ? { toolPosture: cfg.toolPosture } : {}),
    ...(cfg.memory ? { memory: cfg.memory } : {}),
    ...(cfg.contextSynthesis ? { contextSynthesis: cfg.contextSynthesis } : {}),
    ...(cfg.guardrails?.enabled ? { guardrails: cfg.guardrails } : {}),
    ...(cfg.persona?.enabled ? { persona: cfg.persona } : {}),
    ...(cfg.variables?.length ? { variables: cfg.variables } : {}),
    ...(cfg.variables?.length && variableValues && Object.keys(variableValues).length
      ? { variableValues }
      : {}),
  };
}
