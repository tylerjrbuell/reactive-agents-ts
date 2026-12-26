/**
 * Local agent-tool + dynamic spawn-agent registration helpers.
 *
 * Two cohesive registrations that both produce sub-agents from the
 * parent's runtime context:
 *
 *  - createLocalAgentToolRegistration: a fixed-config sub-agent
 *    declared via `.withAgentTool(name, agent)`. Wraps
 *    `toolsMod.createSubAgentExecutor` with parent persona composition,
 *    progress logging, and a handler that returns the sub-agent's
 *    final output text.
 *
 *  - createDynamicSpawnRegistrations: the built-in `spawn-agent` and
 *    `spawn-agents` tool defs registered when
 *    `.withDynamicSubAgents()` is enabled. Wraps the extracted
 *    spawn handlers (T5) over a buildSingleSubAgentTask closure that
 *    captures parent refs.
 *
 * Lifted from builder.ts pre-W25 (6,232-LOC checkpoint).
 */

import { Effect, Exit, Schema } from "effect";
import type {
  AgentDefinition,
  Task,
} from "@reactive-agents/core";
import {
  generateTaskId,
  AgentId,
  EventBus,
  TrustGrantStore,
  childContext,
} from "@reactive-agents/core";
import { startChildRun } from "./child-run.js";
import { currentFileRoot } from "@reactive-agents/tools";
import type {
  ParentContext,
  SpawnToolOptions,
  SubAgentResult,
  ToolDefinition,
} from "@reactive-agents/tools";
import { createLightRuntime } from "../../runtime.js";
import type { LightRuntimeOptions } from "../../runtime.js";
import { ExecutionEngine } from "../../execution-engine.js";
import { buildSubAgentSystemPrompt, interpolateTemplate } from "../helpers.js";
import type { AgentPersona, AgentToolOptions, ProviderName, ToolsOptions } from "../types.js";
import {
  makeSpawnHandlers,
  type SpawnHandlerDeps,
  type SpawnHandlers,
} from "./spawn-handlers.js";
import { foldChildMeter, spendOfChildResult, failedChildSpend } from "./child-spend-probe.js";
import {
  compileSubAgentInputCheck,
  toToolParameters,
  validateSubAgentInput,
} from "./sub-agent-parameters.js";
import type { JsonSchemaObject } from "../../engine/finalize/json-schema-contract.js";
import type { ParentSafetyRails, SubAgentTaskArgs } from "./sub-agent-executor.js";
import { inheritedSafetyRails, resolveSpawningContext } from "./sub-agent-executor.js";
import { childCompletionEnvelope } from "./sub-agent-result-extract.js";
import { resolveChildBudget } from "./sub-agent-strict-budget.js";
import { refusedSpawnResult, withNote } from "./sub-agent-delegation-policy.js";
import { composeCharterPrompt, narrowAllowedByAccess } from "./sub-agent-access.js";
import {
  resolveSubAgentToolNames,
  subAgentToolUniverse,
  unresolvedSubAgentToolsResult,
  withSubAgentToolNote,
} from "./sub-agent-tool-names.js";
import { subAgentCorrelationId, subAgentMemoryId } from "./sub-agent-memory-id.js";
import {
  narrowChildToolPolicy,
  narrowChildTrustGrantStore,
} from "./sub-agent-trust-narrowing.js";

/** Registration entry produced by both helpers — `(toolDef, handler)` pair. */
export interface LocalAgentToolRegistration {
  readonly def: ToolDefinition;
  readonly handler: (
    args: Record<string, unknown>,
  ) => Effect.Effect<unknown, Error>;
}

// ─── Block 1: Local agent-tool ──────────────────────────────────────────────

/**
 * Subset of `@reactive-agents/tools` consumed by the local agent-tool
 * branch. Passed in as a dep so the call site reuses its already-loaded
 * dynamic import.
 */
export interface LocalAgentToolDeps extends ParentSafetyRails {
  readonly toolsMod: {
    readonly createAgentTool: (
      name: string,
      agent: AgentDefinition,
    ) => ToolDefinition;
    readonly composeSubAgentDirectivePrompt: typeof import(
      "@reactive-agents/tools"
    ).composeSubAgentDirectivePrompt;
    readonly finalizeSubAgentResult: typeof import(
      "@reactive-agents/tools"
    ).finalizeSubAgentResult;
  };
  /** Parent agent id — propagated as `parentAgentId` in the sub-task metadata. */
  readonly agentId: string;
  /** The parent agent's name; the child's charter calls its parent by it (falls back to `agentId`). */
  readonly parentName?: string;
  /** `.withDynamicSubAgents({ charter })`: `true` = the charter; absent/false = the pre-charter prompt. */
  readonly charter?: boolean;
  /** Lazy reader for the parent's execution context (forwarded to the sub-agent). */
  readonly getParentContext: () => ParentContext | undefined;
  /**
   * Writer for sub-agent scratchpad entries forwarded to the parent.
   * Called with `sub:<agentName>:<key>` keys during `finalizeSubAgentResult`.
   * Writes into the parent's scratchpad store so the parent can read
   * sub-agent scratchpad entries after the run completes.
   */
  readonly parentScratchpadWriter?: (key: string, value: string) => void;
  /**
   * Parent's `.withTools({ maxCallsPerTool })` caps. The sub-agent runs under
   * them; its own `agent.maxCallsPerTool` is merged over them (own wins per name).
   */
  readonly parentMaxCallsPerTool?: ToolsOptions["maxCallsPerTool"];
}

/**
 * The caps a `.withAgentTool` sub-agent runs under: the parent's, with the
 * sub-agent's own merged over them (own wins per tool name). Pure.
 */
export const subAgentMaxCallsPerTool = (
  parent: ToolsOptions["maxCallsPerTool"],
  own: ToolsOptions["maxCallsPerTool"],
): ToolsOptions["maxCallsPerTool"] =>
  parent === undefined && own === undefined ? undefined : { ...parent, ...own };

/** Per-call values the `.withAgentTool` handler resolves before building the child runtime. */
export interface LocalAgentCall {
  /** Uniquified child id (`sub-<name>-<8 hex>`). */
  readonly childAgentId: string;
  /** Stable parent-scoped memory id (`sub-<parent>-<name>`), see sub-agent-memory-id.ts. */
  readonly memoryAgentId?: string;
  /** Composed system prompt (persona + directive, params interpolated). */
  readonly systemPrompt?: string;
  /** Per-call `tools` arg (like spawn-agent's). Absent: the static `agent.tools` allowlist applies. */
  readonly perCallTools?: readonly string[];
  /**
   * Read-only access with no allowlist anywhere: the child's real tools passed
   * through the read-only gate. Becomes `allowedTools` only; never a required tool.
   */
  readonly gatedUniverse?: readonly string[];
  /** Read-only access left the child no tool: run it with tools off. */
  readonly toolsOff?: boolean;
  /** Parent's EventBus, so child lifecycle events reach the parent (G1). */
  readonly sharedEventBus?: LightRuntimeOptions["sharedEventBus"];
  /** Strict child ceiling (the parent's remaining allowance); absent = the child runs unbudgeted as before. */
  readonly budgetLimits?: LightRuntimeOptions["budgetLimits"];
  /** Monotonically narrowed child tool policy + TrustGrantStore view. */
  readonly toolPolicy?: LightRuntimeOptions["toolPolicy"];
}

/**
 * The `LightRuntimeOptions` a `.withAgentTool` sub-agent runs under: its own
 * config, the parent's `maxCallsPerTool` caps (own merged over them), and the
 * parent's safety rails. Pure.
 */
export const localAgentRuntimeOptions = (
  agentCfg: NonNullable<AgentToolOptions["agent"]>,
  deps: Pick<LocalAgentToolDeps, "parentMaxCallsPerTool" | keyof ParentSafetyRails>,
  call: LocalAgentCall,
): LightRuntimeOptions => {
  const effectiveAllowed = call.perCallTools ?? agentCfg.tools;
  const effectiveRequired =
    effectiveAllowed && effectiveAllowed.length > 0
      ? { tools: [...effectiveAllowed], adaptive: false, maxRetries: 2 }
      : undefined;
  const { parentMaxCallsPerTool } = deps;
  const maxCallsPerTool = subAgentMaxCallsPerTool(parentMaxCallsPerTool, agentCfg.maxCallsPerTool);
  return {
    agentId: call.childAgentId,
    // Same boundary as the dynamic `spawn-agent` path (sub-agent-executor.ts):
    // `childAgentId` is uniquified for correlation, so carry the given name
    // separately for anything that RENDERS the child (status renderer line,
    // run tree). Without it `AgentStarted.agentDisplayName` falls back to
    // "sub-<name>-<epoch>".
    agentDisplayName: agentCfg.name,
    ...(agentCfg.persona?.name ? { personaName: agentCfg.persona.name } : {}),
    ...(call.memoryAgentId !== undefined ? { memoryAgentId: call.memoryAgentId } : {}),
    provider: (agentCfg.provider ?? "test") as ProviderName,
    model: agentCfg.model,
    maxIterations: agentCfg.maxIterations,
    systemPrompt: call.systemPrompt,
    enableReasoning: true,
    // An access level that emptied the allowlist turns tools off (an empty one means unrestricted).
    enableTools: call.toolsOff !== true,
    allowedTools: call.toolsOff === true ? undefined : (effectiveAllowed ?? call.gatedUniverse),
    requiredTools: effectiveRequired,
    sharedEventBus: call.sharedEventBus,
    ...(call.budgetLimits !== undefined ? { budgetLimits: call.budgetLimits } : {}),
    ...(call.toolPolicy !== undefined ? { toolPolicy: call.toolPolicy } : {}),
    ...(maxCallsPerTool !== undefined ? { maxCallsPerTool } : {}),
    // The parent's approval policy (coerced to block in buildLightRuntimeConfig),
    // task contract, fabrication guard and grounding: the same mapping spawn-agent
    // children get, so a `.withAgentTool` child cannot escape the parent's gate.
    ...inheritedSafetyRails(deps),
  };
};

/**
 * The persona a `.withAgentTool` sub-agent runs with: every field passes
 * through (name, tone, traits, responseStyle, ...), and the free-text fields
 * (role, background, instructions) get `{{key}}` interpolation from the call's
 * declared parameters. Pure.
 */
export const localAgentPersona = (
  persona: AgentPersona | undefined,
  customArgs: Record<string, unknown>,
): AgentPersona | undefined =>
  persona
    ? {
        ...persona,
        role: interpolateTemplate(persona.role, customArgs),
        background: interpolateTemplate(persona.background, customArgs),
        instructions: interpolateTemplate(persona.instructions, customArgs),
      }
    : undefined;

/**
 * Build a `(toolDef, handler)` registration for a local sub-agent
 * declared via `.withAgentTool(name, agent)`. The handler executes the
 * sub-agent using `createLightRuntime` and returns its final output as
 * a `SubAgentResult`-shaped object.
 */
export const createLocalAgentToolRegistration = (
  agentTool: AgentToolOptions,
  deps: LocalAgentToolDeps,
): LocalAgentToolRegistration => {
  const { toolsMod, agentId, getParentContext, parentScratchpadWriter } = deps;
  const { createAgentTool, finalizeSubAgentResult } = toolsMod;
  const subName = agentTool.agent!.name;

  // Local agent tool — real sub-agent delegation
  const agentConfig: AgentDefinition = {
    name: subName,
    description: agentTool.agent!.description ?? `Agent: ${subName}`,
    capabilities: [],
  };
  const baseDef = createAgentTool(agentTool.name, agentConfig);

  // Merge declared custom parameters into the tool schema so the parent LLM
  // sees them as typed, dynamic arguments per invocation (GH: structured
  // input for withAgentTool). `input` remains as a catch-all free-form arg.
  // `parameters` is a ToolParameter list or a JSON Schema; a JSON Schema is also
  // checked on every call (sub-agent-parameters.ts).
  const declared = agentTool.agent?.parameters;
  const customParams = toToolParameters(declared);
  const checkInput =
    declared !== undefined && !Array.isArray(declared)
      ? compileSubAgentInputCheck(agentTool.name, declared as JsonSchemaObject)
      : undefined;
  const customNames = new Set(customParams.map((p) => p.name));
  const toolDef: ToolDefinition = {
    ...baseDef,
    ...(customParams.length > 0
      ? { parameters: [...baseDef.parameters.filter((p) => !customNames.has(p.name)), ...customParams] }
      : {}),
    ...(agentTool.agent?.requiresApproval !== undefined
      ? { requiresApproval: agentTool.agent.requiresApproval }
      : {}),
    ...(agentTool.agent?.timeoutMs !== undefined
      ? { timeoutMs: agentTool.agent.timeoutMs }
      : {}),
  };

  // B8-T4: the fixed `.withAgentTool` sub-agent runs forked into the PARENT's
  // fiber tree (Effect.forkScoped + Fiber.await), never on a detached
  // runPromise root. Parent interruption reaches it; a child failure is
  // contained via the Exit and never cascades.
  const handler = (args: Record<string, unknown>) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (checkInput) yield* validateSubAgentInput(agentTool.name, checkInput, args);
        // Build the task string from the caller's args. `input`/`message` are
        // the catch-all free-form task text; any additional declared parameters
        // (e.g. `repo`, `prNumber`, `focus`) are appended as structured context
        // so the sub-agent receives them — they would otherwise be dropped
        // when `input` takes precedence. Mirrors the input normalization in
        // @reactive-agents/tools `createSubAgentExecutor`.
        const hasExplicitTask = typeof args.input === "string" || typeof args.message === "string";
        const taskText =
          typeof args.input === "string"
            ? args.input
            : typeof args.message === "string"
              ? args.message
              : JSON.stringify(args);
        const customArgs: Record<string, unknown> = { ...args };
        delete customArgs.input;
        delete customArgs.message;
        // Only append structured args when they weren't already serialized
        // into taskText (i.e. when input/message was the primary carrier).
        const extra =
          hasExplicitTask && Object.keys(customArgs).length > 0
            ? `\n\nArguments: ${JSON.stringify(customArgs)}`
            : "";
        const task = taskText + extra;

        // Strict parent ceiling: the child runs under what the run has left, or is refused.
        const childBudget = yield* resolveChildBudget(deps.parentBudgetLimits);
        if (childBudget.refusal !== undefined) return refusedSpawnResult(subName, childBudget.refusal);
        const spawningCtx = yield* resolveSpawningContext(agentId);
        const childCtx = childContext(spawningCtx, subName);
        const childAgentId = subAgentCorrelationId(subName, childCtx.runId);

        // Interpolate declared parameters into the sub-agent's system prompt
        // and persona fields so a single `withAgentTool` registration can serve
        // many differently-configured invocations (e.g. review-pr for any repo,
        // any PR number, any focus area). Follows the same `{{key}}`
        // convention as the prompts template engine. Missing keys are left as-is.
        const agentCfg = agentTool.agent!;
        const interpolatedSystemPrompt = interpolateTemplate(
          agentCfg.systemPrompt,
          customArgs,
        );
        const interpolatedPersona = localAgentPersona(agentCfg.persona, customArgs);

        // Per-call tools override (like spawn-agent's `tools` param). Falls
        // back to the static `agent.tools` allowlist when not provided.
        // Resolved against the child's real tools (built-ins + meta-tools; a
        // local agent gets no proxied parent tools) — see sub-agent-tool-names.ts.
        const childUniverse = subAgentToolUniverse();
        const toolResolution = Array.isArray(args.tools)
          ? resolveSubAgentToolNames(
              (args.tools as unknown[]).filter((x): x is string => typeof x === "string"),
              childUniverse,
            )
          : undefined;
        if (toolResolution && toolResolution.tools.length === 0 && toolResolution.unresolved.length > 0) {
          return unresolvedSubAgentToolsResult(subName, toolResolution, childUniverse);
        }
        // Access (`agent.access`): read-only keeps only tools declared read-only.
        // What it drops from the parent's per-call request is told to the parent.
        const access = agentCfg.access ?? "inherit";
        const requestedTools = toolResolution?.tools ?? agentCfg.tools;
        // No list at all: read-only gates the child's whole tool universe (not "unrestricted").
        const narrowed = narrowAllowedByAccess(requestedTools, access, childUniverse);
        const perCallTools = access === "read-only" && requestedTools !== undefined ? narrowed.allowed : toolResolution?.tools;
        const gatedUniverse = access === "read-only" && requestedTools === undefined ? narrowed.allowed : undefined;
        const droppedByAccess = narrowed.dropped.filter((n) => toolResolution?.tools.includes(n));
        const accessNote =
          droppedByAccess.length > 0
            ? `Read-only sub-agent: not given ${droppedByAccess.join(", ")} (not declared read-only).`
            : undefined;
        const composedSystemPrompt = buildSubAgentSystemPrompt(
          interpolatedPersona,
          composeCharterPrompt({
            parentName: deps.parentName ?? agentId,
            childTask: task,
            toolNames: narrowed.toolsOff ? [] : (perCallTools ?? gatedUniverse ?? agentCfg.tools ?? []),
            access,
            steerable: true,
            configSystemPrompt: interpolatedSystemPrompt,
            parentCtx: getParentContext(),
            charter: deps.charter,
          }),
          subName,
        );
        const busOpt = yield* Effect.serviceOption(EventBus);
        const sharedEventBus = busOpt._tag === "Some" ? busOpt.value : undefined;
        const parentGrantStoreOpt = yield* Effect.serviceOption(TrustGrantStore);
        const parentGrantStore =
          parentGrantStoreOpt._tag === "Some"
            ? parentGrantStoreOpt.value
            : deps.parentToolPolicy?.trustGrantStore;
        const parentWorkspaceRoot = yield* currentFileRoot;
        const childBasePolicy = narrowChildToolPolicy(deps.parentToolPolicy, { access });
        const allowedList = narrowed.toolsOff ? [] : (perCallTools ?? gatedUniverse ?? agentCfg.tools);
        const allowedSet = allowedList !== undefined ? new Set(allowedList) : undefined;
        const permits = allowedSet !== undefined ? (name: string) => allowedSet.has(name) : undefined;
        const narrowedGrantStore =
          parentGrantStore !== undefined
            ? narrowChildTrustGrantStore(parentGrantStore, {
                ...(childBasePolicy?.posture !== undefined ? { childPosture: childBasePolicy.posture } : {}),
                access,
                ...(permits !== undefined ? { permits } : {}),
                ...(parentWorkspaceRoot !== undefined ? { workspaceRoot: parentWorkspaceRoot } : {}),
              })
            : undefined;
        const childToolPolicy = narrowChildToolPolicy(deps.parentToolPolicy, {
          access,
          ...(narrowedGrantStore !== undefined ? { trustGrantStore: narrowedGrantStore } : {}),
        });

        const subRuntime = createLightRuntime(
          localAgentRuntimeOptions(agentCfg, deps, {
            childAgentId,
            memoryAgentId: subAgentMemoryId(agentId, subName),
            systemPrompt: composedSystemPrompt,
            ...(perCallTools !== undefined ? { perCallTools } : {}),
            ...(gatedUniverse !== undefined ? { gatedUniverse } : {}),
            ...(narrowed.toolsOff ? { toolsOff: true } : {}),
            sharedEventBus,
            ...(childBudget.budgetLimits !== undefined ? { budgetLimits: childBudget.budgetLimits } : {}),
            ...(childToolPolicy !== undefined ? { toolPolicy: childToolPolicy } : {}),
          }),
        );

        const taskObj: Task = {
          id: generateTaskId(),
          agentId: Schema.decodeSync(AgentId)(childAgentId),
          type: "query" as const,
          input: { question: task },
          priority: "medium" as const,
          status: "pending" as const,
          metadata: {
            tags: [],
            context: { parentAgentId: agentId, runContext: childCtx },
          },
          createdAt: new Date(),
        };

        const childEffect = Effect.gen(function* () {
          const subEngine = yield* ExecutionEngine;
          return yield* subEngine.execute(taskObj);
        }).pipe(Effect.provide(subRuntime));

        // startChildRun gives the child its run scope (carries its RunContext and
        // task id; file root and document store inherited; tool stores, stream
        // sink and resume state fresh) and its own, registered controller.
        const started = yield* startChildRun({
          name: subName,
          task,
          taskId: String(taskObj.id),
          correlationId: childAgentId,
          context: childCtx,
          effect: childEffect,
        });
        const exit = yield* started.fiber.await;

        if (Exit.isSuccess(exit)) {
          const result = exit.value;
          // W5.4 budget inheritance (mirror of sub-agent-executor.ts): the
          // local-agent child runs on a light runtime whose LLM path never
          // feeds the ambient run meter; fold its spend into the parent's
          // meter so `.withBudget()` sees the true run total. The child's
          // prompt/completion split and call count ride along (from its own
          // run meter), so the parent's in/out/llmCalls include the child. A
          // child that reports a total only folds no split. `foldChildMeter`
          // is the one fold shared with the spawn path (child-spend-probe.ts).
          const reported = spendOfChildResult(result.metadata);
          yield* foldChildMeter(result.success === false ? failedChildSpend(reported) : reported, childBudget.release);
          const finalized = finalizeSubAgentResult(
            { name: subName },
            {
              output: String(result.output ?? ""),
              success: result.success,
              tokensUsed: result.metadata.tokensUsed,
              completionEnvelope: childCompletionEnvelope(result),
            },
            parentScratchpadWriter,
          );
          return { ...withNote(withSubAgentToolNote(finalized, toolResolution), accessNote), childId: started.id };
        }
        const summary = Exit.isInterrupted(exit)
          ? "Sub-agent was interrupted before completion"
          : `Sub-agent failed: ${String(exit.cause)}`;
        // A crashed local-agent child has no result and no probe: its spend is
        // unknown, so the parent's cost is marked a lower bound (#300).
        yield* foldChildMeter(failedChildSpend({ tokens: 0, cost: 0 }), childBudget.release);
        const failed = {
          subAgentName: subName,
          success: false,
          summary,
          tokensUsed: 0,
          // Wave 5.3 review fix: stamp the crash (see sub-agent-executor.ts).
          completionStatus: "failed",
        } satisfies SubAgentResult;
        return { ...withNote(withSubAgentToolNote(failed, toolResolution), accessNote), childId: started.id };
      }),
    );
  return { def: toolDef, handler };
};

// ─── Block 2: Dynamic spawn-agent registrations ─────────────────────────────

/**
 * Subset of `@reactive-agents/tools` consumed by the dynamic spawn-agent
 * registration. Only the two tool-def factories are required — the
 * handler implementations live in `./spawn-handlers.ts` (T5) and the
 * sub-agent execution itself in `./sub-agent-executor.ts` (T4).
 */
export interface DynamicSpawnDeps {
  readonly toolsMod: {
    readonly createSpawnAgentTool: (allowedModels?: readonly string[], options?: SpawnToolOptions) => ToolDefinition;
    readonly createSpawnAgentsTool: (allowedModels?: readonly string[], options?: SpawnToolOptions) => ToolDefinition;
    readonly createManageAgentsTool: () => ToolDefinition;
  };
  /** `.withDynamicSubAgents({ timeoutMs })`: blocking spawn tool timeout; unset keeps the tools defaults. */
  readonly timeoutMs?: number;
  /** `.withDynamicSubAgents({ allowedModels })`: shown to the parent's LLM as the `model` choices and enforced per spawn. */
  readonly allowedModels?: readonly string[];
  /**
   * Pre-bound sub-agent task executor — the call site wraps
   * `buildSubAgentTask` (T4) with parent closure refs and passes the
   * resulting closure here. Keeping that wiring at the call site avoids
   * pulling parent refs through this module.
   */
  readonly buildSubAgentTask: (
    args: SubAgentTaskArgs,
  ) => Effect.Effect<SubAgentResult, never, never>;
  /** Pre-bound background starter (see `SpawnHandlerDeps.startBackgroundSubAgent`); same parent closure as `buildSubAgentTask`. */
  readonly startBackgroundSubAgent?: SpawnHandlerDeps["startBackgroundSubAgent"];
}

/**
 * Build the `[spawn-agent, spawn-agents, manage-agents]` registration triple for the
 * built-in dynamic sub-agent tools (registered when
 * `.withDynamicSubAgents()` is on).
 */
export const createDynamicSpawnRegistrations = (
  deps: DynamicSpawnDeps,
): readonly LocalAgentToolRegistration[] => {
  const { toolsMod, buildSubAgentTask, allowedModels } = deps;
  const spawnOptions: SpawnToolOptions = deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {};
  const spawnToolDef = toolsMod.createSpawnAgentTool(allowedModels, spawnOptions);

  const handlers: SpawnHandlers = makeSpawnHandlers({
    buildSubAgentTask,
    ...(deps.startBackgroundSubAgent !== undefined ? { startBackgroundSubAgent: deps.startBackgroundSubAgent } : {}),
    ...(allowedModels !== undefined ? { allowedModels } : {}),
  });

  const spawnAgentsToolDef = toolsMod.createSpawnAgentsTool(allowedModels, spawnOptions);
  return [
    { def: spawnToolDef, handler: handlers.spawnHandler },
    { def: spawnAgentsToolDef, handler: handlers.spawnAgentsHandler },
    { def: toolsMod.createManageAgentsTool(), handler: handlers.manageAgentsHandler },
  ];
};
