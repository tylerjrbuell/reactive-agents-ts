/**
 * Tool / MCP / agent-tool registration block for buildEffect (W26-B step 3).
 *
 * Bakes registrations into the runtime layer via Layer.effectDiscard so they
 * run inside the ManagedRuntime scope (not a throwaway scope). Conditional on
 * any of: agentTools / allowDynamicSubAgents / mcpServers / toolsOptions.tools
 * / toolsOptions.terminal / a scoped shell preset (`builtinSelectionFor`).
 *
 * Extracted verbatim from builder.ts:2213-2374.
 */
import { Effect, Layer } from "effect";
import {
  scopedShellToolFor,
  shellExecuteToolFor,
  shellExecuteHandler,
} from "@reactive-agents/tools";
import { allowedShellPrograms, builtinSelectionFor, ownToolNames } from "../builtins-option.js";
import type {
  ToolDefinition,
  ParentContext,
} from "@reactive-agents/tools";
import type { ContextProfile } from "@reactive-agents/reasoning";
import type { MCPServerConfig } from "../../runtime.js";
import type { ReasoningOptions } from "../../types.js";
import type { TestTurn } from "@reactive-agents/llm-provider";
import type {
  AgentToolOptions,
  ToolsOptions,
  ObservabilityOptions,
} from "../types.js";
import type {
  ParentSafetyRails,
  ParentToolService,
  SubAgentExecutorDeps,
  SubAgentTaskArgs,
} from "./sub-agent-executor.js";
import { buildSubAgentTask } from "./sub-agent-executor.js";
import { startBackgroundSubAgent } from "./background-spawn.js";
import { createRemoteAgentToolRegistration } from "./remote-agent-tools.js";
import {
  createLocalAgentToolRegistration,
  createDynamicSpawnRegistrations,
} from "./local-agent-tools.js";
import { buildToolInitLayer } from "./tool-init-layer.js";
import { approvalCommandsOf } from "./approval-autofeed.js";
import { webSearchRegistration } from "./web-search-registration.js";
import type { ProviderName } from "../types.js";
import type { DynamicSubAgentOptions } from "./sub-agent-delegation-policy.js";

/**
 * Inputs for the tool / MCP / agent-tool registration block. The parent's
 * safety rails ({@link ParentSafetyRails}, cross-cutting inheritance 2026-07-23)
 * pass through to BOTH sub-agent kinds, spawn-agent and `.withAgentTool`.
 */
export interface ToolMcpRegistrationsDeps extends ParentSafetyRails {
  readonly runtimeWithCortex: Layer.Layer<unknown, unknown, unknown>;
  readonly mcpServers: readonly MCPServerConfig[];
  readonly toolsOptions?: ToolsOptions;
  /**
   * The agent's required tool names (`.withRequiredTools`, plus contract
   * `required` tools). A removed CLI name here (`git-cli`) selects a scoped
   * shell-execute, same as in `builtins` / `allowedTools`.
   */
  readonly requiredTools?: readonly string[];
  readonly agentTools: readonly AgentToolOptions[];
  readonly allowDynamicSubAgents: boolean;
  readonly dynamicSubAgentOptions?: DynamicSubAgentOptions;
  /** Optional parent maxIterations ceiling used to bound default dynamic sub-agent maxIterations. */
  readonly parentMaxIterations?: number;
  readonly agentId: string;
  /** The agent's name; sub-agent charters call their parent by it. */
  readonly parentName?: string;
  readonly getParentContext: () => ParentContext | undefined;
  /**
   * Writer for sub-agent scratchpad entries forwarded to the parent.
   * Writes into the parent's scratchpad store (builder state).
   */
  readonly parentScratchpadWriter?: (key: string, value: string) => void;
  readonly parentProvider: ProviderName;
  readonly parentModel?: string;
  readonly parentReasoningOptions?: ReasoningOptions;
  readonly parentEnableGuardrails: boolean;
  readonly parentEnableObservability: boolean;
  readonly parentObservabilityOptions: ObservabilityOptions;
  readonly parentContextProfile?: Partial<ContextProfile>;
  readonly parentEnableCostTracking: boolean;
  /** Inherited deterministic `test`-provider scenario (undefined for real providers). */
  readonly parentTestScenario?: TestTurn[];
}

export interface ToolMcpRegistrationsOutput {
  /** The runtime layer after Layer.merge with the tool-init layer (or unchanged when no registrations). */
  readonly fullRuntime: Layer.Layer<unknown, unknown, unknown>;
}

/** Default maxIterations for dynamically spawned sub-agents when not explicitly configured. */
export const DEFAULT_DYNAMIC_SUBAGENT_MAX_ITERATIONS = 8;

/** Resolve default maxIterations for dynamic sub-agents: explicit option wins, else 8 bounded by parentCap. */
export const resolveDynamicSubAgentMaxIterations = (
  explicit?: number,
  parentCap?: number,
): number => {
  if (explicit !== undefined) return explicit;
  if (parentCap !== undefined && parentCap > 0) {
    return Math.min(DEFAULT_DYNAMIC_SUBAGENT_MAX_ITERATIONS, parentCap);
  }
  return DEFAULT_DYNAMIC_SUBAGENT_MAX_ITERATIONS;
};

export const buildToolMcpRegistrations = (
  deps: ToolMcpRegistrationsDeps,
): Effect.Effect<ToolMcpRegistrationsOutput, never> =>
  Effect.gen(function* () {
    let fullRuntime: Layer.Layer<unknown, unknown, unknown> = deps.runtimeWithCortex;
    // A shell preset (`builtins: ["git"]`) or removed CLI name (`gh-cli`) in
    // builtins / allowedTools / requiredTools registers a scoped shell-execute.
    // The agent's own tool names (custom, agent tools) are not aliases.
    const own = ownToolNames(deps.toolsOptions, deps.agentTools.map((t) => t.name));
    const shellPrograms = builtinSelectionFor(deps.toolsOptions, deps.requiredTools, own).shellPrograms;
    // An allow-list naming a preset but not shell-execute narrows the shell to it.
    const allowedPrograms = allowedShellPrograms(deps.toolsOptions, own);
    // Per-agent web-search keys/providers replace the default handler.
    const webSearchReg = webSearchRegistration(deps.toolsOptions, deps.requiredTools);

    if (
      webSearchReg !== undefined ||
      deps.agentTools.length > 0 ||
      deps.allowDynamicSubAgents ||
      deps.mcpServers.length > 0 ||
      (deps.toolsOptions?.tools?.length ?? 0) > 0 ||
      deps.toolsOptions?.terminal !== undefined ||
      shellPrograms.length > 0
    ) {
      const toolsMod = yield* Effect.promise(
        () => import("@reactive-agents/tools"),
      );

      const {
        createAgentTool,
        createRemoteAgentTool,
        executeRemoteAgentTool,
      } = toolsMod;

      // Collect (definition, handler) pairs — no registration yet.
      type RegEntry = {
        def: ToolDefinition;
        handler: (
          args: Record<string, unknown>,
        ) => Effect.Effect<unknown, Error>;
      };
      const registrations: RegEntry[] = [];
      if (webSearchReg !== undefined) registrations.push(webSearchReg);

      // The parent's safety rails, built once and handed to both sub-agent kinds.
      const parentRails: ParentSafetyRails = {
        ...(deps.parentTaskContract !== undefined ? { parentTaskContract: deps.parentTaskContract } : {}),
        ...(deps.parentFabricationGuard !== undefined ? { parentFabricationGuard: deps.parentFabricationGuard } : {}),
        ...(deps.parentGrounding !== undefined ? { parentGrounding: deps.parentGrounding } : {}),
        ...(deps.parentApprovalPolicy !== undefined ? { parentApprovalPolicy: deps.parentApprovalPolicy } : {}),
        ...(deps.parentToolPolicy !== undefined ? { parentToolPolicy: deps.parentToolPolicy } : {}),
        ...(deps.parentPricingRegistry !== undefined ? { parentPricingRegistry: deps.parentPricingRegistry } : {}),
        ...(deps.parentBudgetLimits !== undefined ? { parentBudgetLimits: deps.parentBudgetLimits } : {}),
      };

      for (const agentTool of deps.agentTools) {
        if (agentTool.remoteUrl) {
          registrations.push(
            createRemoteAgentToolRegistration(
              {
                name: agentTool.name,
                remoteUrl: agentTool.remoteUrl,
              },
              {
                createRemoteAgentTool,
                executeRemoteAgentTool,
              },
            ),
          );
        } else if (agentTool.agent) {
          registrations.push(
            createLocalAgentToolRegistration(agentTool, {
              toolsMod: {
                createAgentTool,
                composeSubAgentDirectivePrompt:
                  toolsMod.composeSubAgentDirectivePrompt,
                finalizeSubAgentResult: toolsMod.finalizeSubAgentResult,
              },
              agentId: deps.agentId,
              ...(deps.parentName !== undefined ? { parentName: deps.parentName } : {}),
              ...(deps.dynamicSubAgentOptions?.charter !== undefined ? { charter: deps.dynamicSubAgentOptions.charter } : {}),
              getParentContext: deps.getParentContext,
              parentScratchpadWriter: deps.parentScratchpadWriter,
              ...parentRails,
              ...(deps.toolsOptions?.maxCallsPerTool !== undefined
                ? { parentMaxCallsPerTool: deps.toolsOptions.maxCallsPerTool }
                : {}),
            }),
          );
        }
      }

      // Mutable ref for the parent's ToolService — set during agentToolInitEffect,
      // read by spawn handler at call time. This avoids duplicate MCP containers
      // by letting sub-agents proxy tool calls through the parent's live connections.
      let parentToolServiceRef: ParentToolService | null = null;

      // Register the built-in spawn-agent tool when dynamic sub-agents are enabled.
      if (deps.allowDynamicSubAgents) {
        const defaultMaxIter = resolveDynamicSubAgentMaxIterations(
          deps.dynamicSubAgentOptions?.maxIterations,
          deps.parentMaxIterations,
        );
        const maxRecursionDepth =
          deps.dynamicSubAgentOptions?.maxRecursionDepth;
        const allowedModels = deps.dynamicSubAgentOptions?.allowedModels;
        const spawnTimeoutMs = deps.dynamicSubAgentOptions?.timeoutMs;
        const maxConcurrentBackground = deps.dynamicSubAgentOptions?.maxConcurrentBackground;

        const executorDeps: SubAgentExecutorDeps = {
              ...(spawnTimeoutMs !== undefined ? { spawnTimeoutMs } : {}),
              ...(maxConcurrentBackground !== undefined ? { maxConcurrentBackground } : {}),
              parentProvider: deps.parentProvider,
              parentModel: deps.parentModel,
              ...(deps.parentName !== undefined ? { parentName: deps.parentName } : {}),
              ...(deps.dynamicSubAgentOptions?.charter !== undefined ? { charter: deps.dynamicSubAgentOptions.charter } : {}),
              ...(deps.dynamicSubAgentOptions?.model !== undefined
                ? { subAgentModel: deps.dynamicSubAgentOptions.model }
                : {}),
              ...(allowedModels !== undefined ? { allowedModels } : {}),
              ...(deps.dynamicSubAgentOptions?.tools !== undefined
                ? { subAgentToolPolicy: deps.dynamicSubAgentOptions.tools }
                : {}),
              defaultMaxIter,
              maxRecursionDepth,
              getParentToolService: () => parentToolServiceRef,
              mcpServers: deps.mcpServers as MCPServerConfig[],
              // A child spawned without `tools` inherits the parent's tools.
              parentToolSurface: {
                allowedTools: deps.toolsOptions?.allowedTools,
                builtins: deps.toolsOptions?.builtins,
                agentToolNames: deps.agentTools.map((a) => a.name),
                focusedTools: deps.toolsOptions?.focusedTools,
              },
              ...(deps.toolsOptions?.availableLazyServers !== undefined
                ? { parentAvailableLazyServers: deps.toolsOptions.availableLazyServers }
                : {}),
              parentReasoningOptions: deps.parentReasoningOptions,
              parentEnableGuardrails: deps.parentEnableGuardrails,
              parentEnableObservability: deps.parentEnableObservability,
              parentObservabilityOptions: deps.parentObservabilityOptions,
              parentContextProfile: deps.parentContextProfile,
              parentEnableCostTracking: deps.parentEnableCostTracking,
              parentTestScenario: deps.parentTestScenario,
              parentAgentId: deps.agentId,
              getParentContext: deps.getParentContext,
              // Cross-cutting inheritance (2026-07-23) — thread the parent's
              // judgment + safety constraints to the child (approval coerced to
              // block in createLightRuntime).
              ...parentRails,
              ...(deps.toolsOptions?.maxCallsPerTool !== undefined
                ? { parentMaxCallsPerTool: deps.toolsOptions.maxCallsPerTool }
                : {}),
              toolsMod: {
                createSubAgentExecutor: toolsMod.createSubAgentExecutor,
                ALWAYS_INCLUDE_TOOLS: toolsMod.ALWAYS_INCLUDE_TOOLS,
                composeSubAgentDirectivePrompt:
                  toolsMod.composeSubAgentDirectivePrompt,
                computeEffectiveTools: toolsMod.computeEffectiveTools,
                subAgentDepthRefusal: toolsMod.subAgentDepthRefusal,
                finalizeSubAgentResult: toolsMod.finalizeSubAgentResult,
                resolveMaxRecursionDepth: toolsMod.resolveMaxRecursionDepth,
              },
        };
        const buildSingleSubAgentTask = (
          t: SubAgentTaskArgs,
          runtimeShared?: import("./sub-agent-executor.js").SubAgentRuntimeShared,
        ): Effect.Effect<
          import("@reactive-agents/tools").SubAgentResult,
          never,
          never
        > => buildSubAgentTask(t, executorDeps, runtimeShared);

        for (const reg of createDynamicSpawnRegistrations({
          toolsMod: {
            createSpawnAgentTool: toolsMod.createSpawnAgentTool,
            createSpawnAgentsTool: toolsMod.createSpawnAgentsTool,
            createManageAgentsTool: toolsMod.createManageAgentsTool,
          },
          buildSubAgentTask: buildSingleSubAgentTask,
          startBackgroundSubAgent: (t, runtimeShared) =>
            startBackgroundSubAgent(t, executorDeps, runtimeShared),
          ...(allowedModels !== undefined ? { allowedModels } : {}),
          ...(spawnTimeoutMs !== undefined ? { timeoutMs: spawnTimeoutMs } : {}),
        })) {
          registrations.push(reg);
        }
      }

      const approvalCommands = approvalCommandsOf(deps.parentApprovalPolicy);
      const toolInitLayer = buildToolInitLayer(deps.runtimeWithCortex, {
        toolsMod: {
          ToolService: toolsMod.ToolService,
        },
        mcpServers: deps.mcpServers as MCPServerConfig[],
        toolsOptions: deps.toolsOptions,
        registrations,
        shellExecuteToolFor,
        scopedShellToolFor,
        shellPrograms,
        ...(allowedPrograms !== undefined ? { allowedShellPrograms: allowedPrograms } : {}),
        // The agent's own approval policy (carried here as `parentApprovalPolicy`
        // for sub-agents): the shell gets the command rules the kernel gate
        // reads, never rules from anywhere else.
        ...(approvalCommands !== undefined ? { approvalCommands } : {}),
        shellExecuteHandler,
        onToolServiceResolved: (ts) => {
          parentToolServiceRef = ts;
        },
      });

      fullRuntime = Layer.merge(deps.runtimeWithCortex, toolInitLayer);
    }

    return { fullRuntime };
  });
