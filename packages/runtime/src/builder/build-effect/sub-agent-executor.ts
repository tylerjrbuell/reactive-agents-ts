/**
 * Sub-agent task executor — builds and runs an isolated sub-agent for
 * a delegated task. Used by both spawnHandler (single) and
 * spawnAgentsHandler (batch).
 *
 * Owns: createLightRuntime invocation for the sub-agent runtime, parent MCP
 * tool proxy setup, tool filtering & scoping (META_TOOL_NAMES, allowedTools →
 * required-tools conversion), persona composition, task result unwrapping,
 * tool-usage extraction.
 *
 * B8-T4 (2026-07-20): the child no longer runs on a DETACHED root fiber
 * (`await Effect.runPromise(subEffect)`). `buildSubAgentTask` now returns an
 * Effect that forks the child into the PARENT's fiber tree (`Effect.forkScoped`
 * + `Fiber.await`) on the parent's shared service stack. Interrupting the parent
 * therefore reaches in-flight children (real cancellation), and a FAILED child
 * surfaces as `SubAgentResult{success:false}` — `Fiber.await` returns an `Exit`,
 * so a child failure can never cascade to fail the parent.
 */

import { Context, Effect, Exit, type Scope, Schema } from "effect";
import type { Task, TaskResult, RunContext } from "@reactive-agents/core";
import {
  generateTaskId,
  AgentId,
  EventBus,
  rootContext,
  childContext,
} from "@reactive-agents/core";
import { currentRunContext } from "@reactive-agents/core/internal/run-scope";
import type { ChildAgentHandle } from "../../child-agents.js";
import { startChildRun } from "./child-run.js";
import type { TestTurn } from "@reactive-agents/llm-provider";
import type { ToolParameter } from "@reactive-agents/tools";
import { ObservabilityService, ChildDashboardRegistry } from "@reactive-agents/observability";

import { buildSubAgentLogPrefix } from "./log-prefix.js";
import { resolveChildBudget } from "./sub-agent-strict-budget.js";
import { makeChildSpendProbe, foldChildMeter, spendOfChildResult, failedChildSpend } from "./child-spend-probe.js";
import {
  resolveSubAgentToolNames,
  subAgentToolUniverse,
  unresolvedSubAgentToolsResult,
  withSubAgentToolNote,
} from "./sub-agent-tool-names.js";
import { subAgentMemoryId } from "./sub-agent-memory-id.js";
import {
  inheritableParentTools,
  inheritedBuiltinNames,
  inheritedChildAllowedTools,
  type ParentToolSurface,
} from "./sub-agent-inherited-tools.js";
export { buildSubAgentLogPrefix };

/** Per-execution shared handles resolved from the parent's ambient context. */
export interface SubAgentRuntimeShared {
  /** Parent's EventBus instance — shared so child events reach the parent bus (G1). */
  readonly sharedEventBus?: Context.Tag.Service<typeof EventBus>;
  /**
   * The run's ChildDashboardRegistry instance — threaded down exactly like
   * `sharedEventBus` so a child that itself spawns a grandchild resolves the
   * SAME (root-originated) registry, not a fresh/absent one. Only the root's
   * runtime construction creates this; every descendant just re-threads it.
   */
  readonly sharedChildDashboardRegistry?: Context.Tag.Service<typeof ChildDashboardRegistry>;
}
import type {
  ParentContext,
  SubAgentResult,
  SubAgentRawResult,
  SubAgentToolAccess,
} from "@reactive-agents/tools";
import {
  accessGate,
  allOf,
  composeCharterPrompt,
  narrowRequestedTools,
  tightenAccess,
} from "./sub-agent-access.js";
import { childHasDiscoverableTools, childReasoningOptions } from "./child-tool-discovery.js";
import { createLightRuntime } from "../../runtime.js";
import type { MCPServerConfig, LightRuntimeOptions } from "../../runtime.js";
import { ExecutionEngine } from "../../execution-engine.js";
import { buildSubAgentSystemPrompt } from "../helpers.js";
import type {
  ReasoningOptions,
} from "../../types.js";
import type {
  AgentPersona,
  ProviderName,
  ObservabilityOptions,
} from "../types.js";
import type {
  ContextProfile,
  RunLedger,
} from "@reactive-agents/reasoning";
import { mergePassLedger } from "@reactive-agents/reasoning";
import { makeSpawnHandlers } from "./spawn-handlers.js";
import {
  dropUnregisteredDelegation,
  policyChildAllowed,
  refusedSpawnResult,
  toolPolicyGate,
  withNote,
  type SubAgentToolPolicy,
} from "./sub-agent-delegation-policy.js";

// ─── Sub-agent meta-tool blacklist for delegated-tools-used computation ───
//
// These tools are filtered out of `delegatedToolsUsed` because they're
// orchestration plumbing (final-answer/task-complete/checkpoint) or
// optional helpers that should not count as the sub-agent's "real work".
const META_TOOL_NAMES: ReadonlySet<string> = new Set([
  "final-answer",
  "task-complete",
  "context-status",
  "brief",
  "pulse",
  "find",
  "recall",
  "checkpoint",
]);

/** Per-task arguments for a single sub-agent dispatch. */
export interface SubAgentTaskArgs {
  task: string;
  name: string;
  role?: string;
  instructions?: string;
  tone?: string;
  tools?: string[];
  /** Model for this child, already checked against `allowedModels` by the spawn handler. */
  model?: string;
  /** Spawn call's access request; only tightens the developer default (sub-agent-access.ts). */
  access?: SubAgentToolAccess;
  /** Children spawned together by one `spawn-agents` call; each gets 1/n of a strict budget. */
  batchSize?: number;
}

/** Tool definition shape proxied from the parent's ToolService (MCP or the parent's own tools). */
interface ParentMcpToolDef {
  readonly name: string;
  readonly mutatesExternalState?: boolean;
  readonly requiresApproval?: boolean;
  readonly source?: string;
  readonly description?: string;
  readonly parameters?: ReadonlyArray<ToolParameter>;
}

/**
 * Cross-cutting inheritance (2026-07-23): the parent's judgment + safety rails a
 * sub-agent runs under. Both sub-agent kinds carry them, `spawn-agent` (via
 * {@link SubAgentExecutorDeps}) and `.withAgentTool()` (via `LocalAgentToolDeps`),
 * so a child is judged against the same contract / fabrication guard / grounding
 * and a gated tool it calls is refused rather than executed unattended.
 */
export interface ParentSafetyRails {
  /** Parent's TaskContract: the child's answer is judged against it. */
  readonly parentTaskContract?: import("@reactive-agents/core").TaskContract;
  /** Parent's fabrication guard: the child's ungrounded answer is enforced. */
  readonly parentFabricationGuard?: import("@reactive-agents/reasoning").FabricationGuardMode;
  /** Parent's evidence-grounding config. */
  readonly parentGrounding?: import("../types.js").GroundingOptions;
  /** Parent's approval policy (coerced to block in the child, see buildLightRuntimeConfig). */
  readonly parentApprovalPolicy?: import("../types.js").ApprovalPolicyConfig;
  /** Parent's user prices (`withModelPricing` / dynamic pricing): a strict child must price its calls the same. */
  readonly parentPricingRegistry?: LightRuntimeOptions["pricingRegistry"];
  /** The spawning agent's own run budget: a strict ceiling in it caps each child (sub-agent-strict-budget.ts). */
  readonly parentBudgetLimits?: LightRuntimeOptions["budgetLimits"];
}

/**
 * Map {@link ParentSafetyRails} onto the child's `LightRuntimeOptions` fields,
 * omitting each the parent did not set. The one mapping both sub-agent kinds
 * use. Pure.
 */
export const inheritedSafetyRails = (
  rails: ParentSafetyRails,
): Pick<LightRuntimeOptions, "taskContract" | "fabricationGuard" | "grounding" | "approvalPolicy" | "pricingRegistry"> => ({
  ...(rails.parentPricingRegistry !== undefined ? { pricingRegistry: rails.parentPricingRegistry } : {}),
  ...(rails.parentTaskContract !== undefined ? { taskContract: rails.parentTaskContract } : {}),
  ...(rails.parentFabricationGuard !== undefined ? { fabricationGuard: rails.parentFabricationGuard } : {}),
  ...(rails.parentGrounding !== undefined ? { grounding: rails.parentGrounding } : {}),
  ...(rails.parentApprovalPolicy !== undefined ? { approvalPolicy: rails.parentApprovalPolicy } : {}),
});

/**
 * Closure-captured state lifted out of buildEffect()'s body.
 * The call site in builder.ts wraps `buildSubAgentTask` with these
 * captured refs so each invocation sees fresh values. The parent's safety
 * rails ride {@link ParentSafetyRails}.
 */
export interface SubAgentExecutorDeps extends ParentSafetyRails {
  /** Inherited LLM provider (parent's). */
  readonly parentProvider: ProviderName;
  /** Inherited model id (parent's) — optional, mirrors builder field. */
  readonly parentModel: string | undefined;
  /** The spawning agent's name, shown to the child in its charter (falls back to `parentAgentId`). */
  readonly parentName?: string;
  /** `.withDynamicSubAgents({ charter })`: `true` = the charter; absent/false = the pre-charter prompt. */
  readonly charter?: boolean;
  /** `.withDynamicSubAgents({ model })`: the model a child runs on when the spawn call names none. */
  readonly subAgentModel?: string;
  /** `.withDynamicSubAgents({ allowedModels })`: models the parent's LLM may pick; children that sub-delegate get the same list. */
  readonly allowedModels?: readonly string[];
  /** `.withDynamicSubAgents({ tools })`: allow / deny for the tools a child may use. */
  readonly subAgentToolPolicy?: SubAgentToolPolicy;
  /** Default max iterations for spawned sub-agents. */
  readonly defaultMaxIter: number;
  /**
   * Recursion cap for nested delegation (B8-T5). When a spawning agent's
   * `RunContext.depth` is already `>= maxRecursionDepth`, delegation is refused
   * (a tool-result observation, never a throw). `undefined` ⇒ framework default
   * (`resolveMaxRecursionDepth`).
   */
  readonly maxRecursionDepth?: number;
  /**
   * Live getter for the parent's ToolService — assigned during
   * agentToolInitEffect and read at sub-agent dispatch time. Returning
   * null means parent tools are unavailable.
   */
  readonly getParentToolService: () => unknown | null;
  /** Configured MCP servers (used to gate proxy setup). */
  readonly mcpServers: ReadonlyArray<MCPServerConfig>;
  /**
   * Parent tool config a child spawned without `tools` inherits
   * (sub-agent-inherited-tools.ts). Absent = only built-ins named on the spawn
   * call and proxied MCP tools reach the child.
   */
  readonly parentToolSurface?: ParentToolSurface;
  /** Inherited reasoning options. */
  readonly parentReasoningOptions: ReasoningOptions | undefined;
  /** Inherited guardrails toggle. */
  readonly parentEnableGuardrails: boolean | undefined;
  /** Inherited observability toggle. */
  readonly parentEnableObservability: boolean | undefined;
  /** Inherited observability options (logPrefix overridden for nesting). */
  readonly parentObservabilityOptions: ObservabilityOptions | undefined;
  /** Inherited context profile (Partial — builder field is `Partial<ContextProfile>`). */
  readonly parentContextProfile: Partial<ContextProfile> | undefined;
  /** Inherited cost-tracking toggle. */
  readonly parentEnableCostTracking: boolean | undefined;
  /**
   * Inherited deterministic `test`-provider scenario. Passed through so a
   * sub-agent driven by the `test` provider is scriptable (delays, tool calls)
   * the same way its parent is — undefined for real providers.
   */
  readonly parentTestScenario: TestTurn[] | undefined;
  /** Parent agent id — used as a fallback `RunContext.agentId` and stamped as
   *  `parentAgentId` on the child's task metadata so the child's events
   *  (published on the shared bus) are attributable to this parent (audit G1). */
  readonly parentAgentId: string;
  /** Lazy reader for the parent's execution context (tool results, task description). */
  readonly getParentContext: () => ParentContext | undefined;
  /**
   * Parent's `.withTools({ maxCallsPerTool })` caps. A spawned child runs under
   * them; `spawn-agent` arguments come from the model, so they cannot loosen them.
   */
  readonly parentMaxCallsPerTool?: import("../types.js").ToolsOptions["maxCallsPerTool"];
  /**
   * Resolver for the @reactive-agents/tools module — the call site
   * already imported it dynamically, so we receive it directly to avoid
   * a redundant dynamic import inside this hot path.
   */
  readonly toolsMod: {
    createSubAgentExecutor: typeof import(
      "@reactive-agents/tools"
    ).createSubAgentExecutor;
    ALWAYS_INCLUDE_TOOLS: typeof import(
      "@reactive-agents/tools"
    ).ALWAYS_INCLUDE_TOOLS;
    composeSubAgentDirectivePrompt: typeof import(
      "@reactive-agents/tools"
    ).composeSubAgentDirectivePrompt;
    computeEffectiveTools: typeof import(
      "@reactive-agents/tools"
    ).computeEffectiveTools;
    subAgentDepthRefusal: typeof import(
      "@reactive-agents/tools"
    ).subAgentDepthRefusal;
    finalizeSubAgentResult: typeof import(
      "@reactive-agents/tools"
    ).finalizeSubAgentResult;
    resolveMaxRecursionDepth: typeof import(
      "@reactive-agents/tools"
    ).resolveMaxRecursionDepth;
  };
}

/**
 * Resolve the RunContext of the agent that is *doing* the spawning.
 *
 * Authority: the active run scope's RunContext (a running child's own scope,
 * so nested spawns derive correctly). Outside any run it falls back to a
 * fresh depth-0 root (a top-level parent), never a WRONG attribution.
 */
export const resolveSpawningContext = (
  parentAgentId: string,
): Effect.Effect<RunContext, never, never> =>
  Effect.map(currentRunContext, (ctx) => ctx ?? rootContext(`run-${crypto.randomUUID().slice(0, 8)}`, parentAgentId));

/** Pull the successful, non-meta tools a sub-agent used from its reasoning steps. */
const extractDelegatedToolsUsed = (result: TaskResult): string[] => {
  const subReasoningSteps = ((
    result.metadata as { reasoningSteps?: unknown }
  ).reasoningSteps ?? []) as Array<{
    type?: string;
    content?: string;
    metadata?: {
      toolUsed?: string;
      observationResult?: {
        success?: boolean;
        delegatedToolsUsed?: readonly string[];
      };
    };
  }>;
  return [...subReasoningSteps.entries()]
    .flatMap(([index, step]) => {
      if (step.type !== "action") return [] as string[];
      const toolName =
        step.metadata?.toolUsed ??
        (typeof step.content === "string"
          ? step.content.split("(")[0]?.trim()
          : undefined);
      const observationStep = subReasoningSteps[index + 1];
      const observationResult = observationStep?.metadata?.observationResult;
      const succeeded =
        observationStep?.type === "observation"
          ? observationResult?.success !== false
          : true;
      if (!succeeded) return [] as string[];
      const nestedDelegated = Array.isArray(observationResult?.delegatedToolsUsed)
        ? observationResult.delegatedToolsUsed.filter(
            (name): name is string => typeof name === "string" && name.length > 0,
          )
        : [];
      const directTool =
        toolName &&
        !META_TOOL_NAMES.has(toolName) &&
        toolName !== "spawn-agent" &&
        !toolName.startsWith("agent-")
          ? [toolName]
          : [];
      return [...directTool, ...nestedDelegated];
    })
    .filter((toolName, index, arr) => arr.indexOf(toolName) === index);
};

/**
 * The child's run-scoped RunLedger off its TaskResult (Wave C.2 slice 1 put it
 * there). Guarded, not cast: a child that recorded nothing (or a shape drift)
 * degrades to undefined rather than crossing a non-array into the parent's
 * ledger merge.
 */
const extractChildRunLedger = (result: TaskResult): RunLedger | undefined => {
  const ledger = (result.metadata as { runLedger?: unknown }).runLedger;
  return Array.isArray(ledger) ? (ledger as RunLedger) : undefined;
};

/**
 * The child's completion envelope off its engine result (Wave 5.3 delegation-
 * laundering join). Guarded, not cast: reads the top-level `terminatedBy` /
 * `success` the engine stamps plus the FOLD-forwarded honesty markers on
 * metadata (`outstandingCriteria`, `harnessAuthoredOutput`,
 * `budgetTerminalPartial` — cast through as unknown keys since core's
 * `ResultMetadata` schema does not declare them). A shape drift degrades to
 * "completed"/"failed" off the success bit alone, never to a forged partial.
 *
 * Always returns an envelope (the parent join needs completed envelopes too —
 * `joinEnvelopes` over all children, not just the unhappy ones).
 */
export const childCompletionEnvelope = (
  result: TaskResult,
): NonNullable<SubAgentRawResult["completionEnvelope"]> => {
  const md = result.metadata as unknown as Record<string, unknown>;
  const outstanding = md.outstandingCriteria;
  const partialMarkers =
    (Array.isArray(outstanding) && outstanding.length > 0) ||
    md.harnessAuthoredOutput === true ||
    md.budgetTerminalPartial === true;
  const terminatedBy: unknown = (result as unknown as Record<string, unknown>).terminatedBy;
  // Order matters: a partial-capped child arrives with success:false AND
  // markers (the FOLD veto flips the bit), so the markers must be read before
  // the success bit — otherwise every honest partial degrades to "failed".
  const completionStatus =
    terminatedBy === "abstained"
      ? ("abstained" as const)
      : partialMarkers
        ? ("partial" as const)
        : !result.success
          ? ("failed" as const)
          : ("completed" as const);
  return {
    completionStatus,
    ...(md.harnessAuthoredOutput === true ? { harnessAuthoredOutput: true as const } : {}),
    ...(md.budgetTerminalPartial === true ? { budgetTerminalPartial: true as const } : {}),
    ...(typeof md.verificationWarning === "string" ? { verificationWarning: md.verificationWarning } : {}),
  };
};

/**
 * A sub-agent that was started, or refused before it started. `await` settles
 * with its result and never fails; `handle` controls the live child (absent
 * for a refusal, which started nothing).
 */
export interface StartedSubAgent {
  readonly childId: string | undefined;
  readonly handle?: ChildAgentHandle;
  readonly await: Effect.Effect<SubAgentResult, never, never>;
}

/** A refusal: nothing started, `await` is the result already. */
const refused = (result: SubAgentResult): StartedSubAgent => ({ childId: undefined, await: Effect.succeed(result) });

/**
 * Build and execute a single sub-agent task, forked into the parent's fiber
 * tree. Shared by spawnHandler (singular) and spawnAgentsHandler (batch).
 * Blocking: it starts the child ({@link startSubAgentTask}) and awaits it.
 *
 * Returns an Effect (never fails) that yields a structured `SubAgentResult`.
 * The child runs on the parent's shared EventBus (G1) and, because it is forked
 * with `Effect.forkScoped` inside the caller's scope, is interrupted when the
 * parent is interrupted (real cancellation). Child failures are contained via
 * the `Exit` returned by `Fiber.await` — they never cascade to the parent.
 */
export const buildSubAgentTask = (
  t: SubAgentTaskArgs,
  deps: SubAgentExecutorDeps,
  runtimeShared?: SubAgentRuntimeShared,
): Effect.Effect<SubAgentResult, never, never> =>
  Effect.scoped(Effect.flatMap(startSubAgentTask(t, deps, runtimeShared), (started) => started.await));

/**
 * Start a sub-agent and return at once: the child's fiber is running and
 * registered in the spawning run's child registry (`child-agents.ts`) before
 * this resolves. The result comes from `await` (see {@link StartedSubAgent}).
 * The child lives in the caller's scope: it is interrupted when that scope
 * closes, so a caller that does not await must keep the scope open.
 * Refusals (depth, budget, tool policy) start nothing.
 */
export const startSubAgentTask = (
  t: SubAgentTaskArgs,
  deps: SubAgentExecutorDeps,
  runtimeShared?: SubAgentRuntimeShared,
): Effect.Effect<StartedSubAgent, never, Scope.Scope> =>
    Effect.gen(function* () {
      const {
        parentProvider,
        parentModel,
        subAgentModel,
        allowedModels,
        subAgentToolPolicy,
        defaultMaxIter,
        maxRecursionDepth,
        getParentToolService,
        mcpServers,
        parentToolSurface,
        parentReasoningOptions,
        parentEnableGuardrails,
        parentEnableObservability,
        parentObservabilityOptions,
        parentContextProfile,
        parentEnableCostTracking,
        parentTestScenario,
        parentAgentId,
        getParentContext,
        parentMaxCallsPerTool,
        toolsMod,
      } = deps;
      const sharedEventBus = runtimeShared?.sharedEventBus;
      const sharedChildDashboardRegistry = runtimeShared?.sharedChildDashboardRegistry;

      // ── Depth guard (B8-T5) ── the spawning agent's RunContext drives the cap.
      const spawningCtx = yield* resolveSpawningContext(parentAgentId);
      const maxDepth = toolsMod.resolveMaxRecursionDepth(maxRecursionDepth);
      if (spawningCtx.depth >= maxDepth) {
        // Refusal is an observation the model can route around, never a throw.
        return refused(toolsMod.subAgentDepthRefusal(t.name, maxDepth));
      }
      // Strict parent ceiling: the child runs under what the run has left, or is refused.
      const childBudget = yield* resolveChildBudget(deps.parentBudgetLimits, t.batchSize);
      if (childBudget.refusal !== undefined) return refused(refusedSpawnResult(t.name, childBudget.refusal));
      const childCtx = childContext(spawningCtx, t.name);
      // Lineage for the rolled-up dashboard: every descendant records into the
      // SAME flat, root-level registry (see run-registry.ts), so without this
      // a grandchild renders as a misleading SIBLING of its parent instead of
      // nested underneath it. `spawningCtx` is the RunContext of the agent
      // DOING this dispatch (resolved above); depth > 0 means that agent is
      // itself a sub-agent (its `agentId` was set to its own `t.name` by
      // `childContext` when IT was spawned — see line 330 below/above), so its
      // `agentId` is exactly the display name to attribute as the parent. A
      // direct child of the root (spawningCtx.depth === 0) gets no parentName.
      const spawningAgentName =
        spawningCtx.depth > 0 ? spawningCtx.agentId : undefined;

      // Depth- and name-aware log prefix so a sub-agent's lines are FOLLOWABLE.
      // The old prefix was a flat "  │ " for every child at every depth: with
      // parallel or nested children the lines interleaved into one indistinct
      // stream — you could not tell which agent said what, nor how deep it was.
      // execution-engine prepends this to EVERY log line (info/debug/warn/error).
      const childLogPrefix = buildSubAgentLogPrefix(childCtx.depth, t.name);

      const agentId = `sub-${t.name}-${Date.now()}`;
      const persona: AgentPersona | undefined =
        t.role || t.instructions || t.tone
          ? { role: t.role, instructions: t.instructions, tone: t.tone }
          : undefined;

      // ── Collect parent's MCP tool definitions for proxy ──
      // List the parent's already-connected tools and register proxy handlers
      // that route calls through the parent's ToolService (no duplicate Docker).
      let parentMcpToolDefs: ParentMcpToolDef[] = [];
      // Parent tools that are neither built-in nor MCP (custom tools, the
      // terminal shell), proxied the same way (sub-agent-inherited-tools.ts).
      let parentOwnToolDefs: ParentMcpToolDef[] = [];
      // False while MCP servers are configured but their tools could not be
      // listed: names are then passed through, never dropped as unknown.
      let childToolNamesKnown = mcpServers.length === 0;
      let parentListedDefs: ReadonlyArray<ParentMcpToolDef> = [];
      const parentToolServiceRef = getParentToolService();
      if (parentToolServiceRef && (mcpServers.length > 0 || parentToolSurface !== undefined)) {
        const listed = yield* Effect.either(
          (
            parentToolServiceRef as {
              listTools: () => Effect.Effect<
                ReadonlyArray<ParentMcpToolDef>,
                Error
              >;
            }
          ).listTools(),
        );
        if (listed._tag === "Right") {
          parentListedDefs = listed.right;
          parentMcpToolDefs = listed.right.filter(
            (m) => m.source === "mcp" || m.name?.includes("/"),
          );
          if (parentToolSurface !== undefined) {
            parentOwnToolDefs = inheritableParentTools(listed.right, parentToolSurface);
          }
          childToolNamesKnown = true;
        }
        // Left ⇒ parent tools unavailable — sub-agent gets built-ins only.
      }
      const proxiedToolDefs = [...parentMcpToolDefs, ...parentOwnToolDefs];

      // Developer tool policy (`withDynamicSubAgents({ tools })`) plus tool
      // access (`tools.access`, tightened by the spawn call): `undefined`
      // when neither is set, and then every `permits` call below is true, so the
      // default path is unchanged. A denied tool is not registered in the child
      // at all (a proxied MCP tool would otherwise join its allowlist).
      const policyGate = toolPolicyGate(subAgentToolPolicy);
      const access = tightenAccess(subAgentToolPolicy?.access, t.access);
      const readOnlyGate = accessGate(access, parentListedDefs);
      const gate = allOf(policyGate, readOnlyGate);
      const permits = (name: string): boolean => gate === undefined || gate(name);
      const proxyToRegister = proxiedToolDefs.filter((m) => permits(m.name));
      const scopedMcpDefs = parentMcpToolDefs.filter((m) => permits(m.name));

      // Delegation the child is actually given: nesting is opt-in (an explicit
      // `maxRecursionDepth` below the cap) and the policy must permit the tool.
      // A child is only ever told about delegation tools it really has.
      const nestingOpen = maxRecursionDepth !== undefined && childCtx.depth < maxDepth;
      const childSpawnToolNames = nestingOpen
        ? (["spawn-agent", "spawn-agents"] as const).filter(permits)
        : [];
      const registerChildSpawn = childSpawnToolNames.length > 0;

      // Resolve the requested names against the tools the child will have
      // (`umami_get_website_stats` → `umami/get_website_stats`) before they
      // become its allowlist and required tools. Nothing resolves ⇒ do not
      // start a child that could only fail with an empty toolbox.
      const childUniverse = subAgentToolUniverse(proxiedToolDefs.map((m) => m.name));
      const toolResolution =
        t.tools !== undefined && childToolNamesKnown
          ? resolveSubAgentToolNames(t.tools, childUniverse)
          : undefined;
      if (toolResolution && toolResolution.tools.length === 0 && toolResolution.unresolved.length > 0) {
        return refused(unresolvedSubAgentToolsResult(t.name, toolResolution, childUniverse));
      }

      // The parent's per-spawn `tools` can only narrow: drop delegation tools
      // the child was not given (a required-but-unregistered tool fails as
      // "Tool not found"), then drop what the policy denies. Both tell the
      // parent's model what went, and a request left with nothing starts no child.
      const requestedTools = toolResolution?.tools ?? t.tools;
      const delegation =
        requestedTools !== undefined
          ? dropUnregisteredDelegation(requestedTools, childSpawnToolNames)
          : undefined;
      const policyCheck =
        delegation !== undefined ? narrowRequestedTools(delegation.tools, policyGate, readOnlyGate) : undefined;
      const requestNote = [delegation?.note, policyCheck?.note].filter((n) => n !== undefined).join(" ") || undefined;
      if (
        requestedTools !== undefined &&
        requestedTools.length > 0 &&
        (policyCheck?.granted.length ?? 0) === 0
      ) {
        return refused(refusedSpawnResult(
          t.name,
          `Sub-agent not started: none of the requested tools can be used. ${requestNote ?? ""}`.trim(),
        ));
      }
      const grantedTools = policyCheck?.granted;

      // Auto-scope: when no explicit whitelist was given, filter MCP tools by
      // task relevance so the sub-agent doesn't see all 40+ tools.
      let subAllowed = toolsMod.computeEffectiveTools(grantedTools);
      if (
        (!subAllowed || subAllowed.length === 0) &&
        scopedMcpDefs.length > 0
      ) {
        const { filterToolsByRelevance } = yield* Effect.promise(
          () => import("@reactive-agents/reasoning"),
        );
        const mcpSchemas = scopedMcpDefs.map((m) => ({
          name: m.name,
          description: m.description ?? "",
          parameters: m.parameters ?? [],
        }));
        const filtered = filterToolsByRelevance(t.task, mcpSchemas);
        if (
          filtered.primary.length > 0 &&
          filtered.primary.length < mcpSchemas.length * 0.7
        ) {
          subAllowed = [...filtered.primary.map((s) => s.name)];
        }
      }

      // subRequiredTools must exclude ALWAYS_INCLUDE_TOOLS (e.g. recall).
      const subRequiredToolNames =
        subAllowed?.filter(
          (tn) => !toolsMod.ALWAYS_INCLUDE_TOOLS.includes(tn as never),
        ) ?? [];

      // No `tools` on the spawn call ⇒ the child inherits the parent's tool
      // surface (allowed, never required). An explicit list narrows instead.
      const inheritedAllowed =
        t.tools === undefined && parentToolSurface !== undefined
          ? inheritedChildAllowedTools({
              scoped: subAllowed,
              mcpNames: parentMcpToolDefs.map((m) => m.name),
              inherited: [
                ...inheritedBuiltinNames(parentToolSurface),
                ...parentOwnToolDefs.map((m) => m.name),
              ],
            })
          : subAllowed;
      // Policy narrows the inherited surface (an explicit `tools` list was
      // already checked above). A policy that leaves nothing runs the child
      // with tools off: an empty allowlist would mean "unrestricted".
      const policyAllowed =
        gate !== undefined && t.tools === undefined
          ? policyChildAllowed(
              inheritedAllowed,
              [...proxyToRegister.map((m) => m.name), ...childSpawnToolNames],
              gate,
            )
          : undefined;
      const childHasNoTools = policyAllowed !== undefined && policyAllowed.length === 0;
      const childAllowed = policyAllowed !== undefined && !childHasNoTools ? policyAllowed : inheritedAllowed;
      const subRequiredTools =
        subRequiredToolNames.length > 0 && !childHasNoTools
          ? { tools: subRequiredToolNames, adaptive: false, maxRetries: 2 }
          : undefined;

      // The child's charter names its real, final tool set (never the offered one).
      const composedSystemPrompt = buildSubAgentSystemPrompt(
        persona,
        composeCharterPrompt({
          parentName: spawningAgentName ?? deps.parentName ?? parentAgentId,
          childTask: t.task,
          toolNames: childHasNoTools
            ? []
            : (childAllowed ?? [...proxyToRegister.map((m) => m.name), ...childSpawnToolNames]),
          access,
          steerable: true,
          parentCtx: getParentContext(),
          charter: deps.charter,
        }),
        t.name,
      );

      const childReasoning = childReasoningOptions(
        parentReasoningOptions,
        childHasDiscoverableTools({
          allowedTools: childHasNoTools ? undefined : childAllowed,
          proxiedToolCount: childHasNoTools ? 0 : proxyToRegister.length,
          hasSpawnTools: registerChildSpawn && !childHasNoTools,
        }),
      );
      const subRuntime = createLightRuntime({
        agentId,
        // `agentId` is uniquified for correlation (`sub-<name>-<epoch>`), which is
        // NOT fit to render. Thread the given name so the child's `AgentStarted`
        // carries a clean `agentDisplayName` ("researcher") for the status
        // renderer's collapsed sub-agent line — without this the line showed the
        // raw id. Pinned by tests/subagent/child-observability.test.ts.
        agentDisplayName: t.name,
        // Memory identity is stable per (parent, name); `agentId` stays unique.
        memoryAgentId: subAgentMemoryId(parentAgentId, t.name),
        provider: parentProvider ?? "test",
        // Spawn call's model (checked against `allowedModels`), else the
        // developer's `model` default, else the parent's.
        model: t.model ?? subAgentModel ?? parentModel,
        maxIterations: defaultMaxIter,
        systemPrompt: composedSystemPrompt,
        enableReasoning: true,
        enableTools: !childHasNoTools,
        allowedTools: childHasNoTools ? undefined : childAllowed,
        requiredTools: subRequiredTools,
        reasoningOptions: childReasoning,
        enableGuardrails: parentEnableGuardrails,
        enableObservability: parentEnableObservability,
        // Only inherit the parent's observabilityOptions (e.g. `verbosity`) when
        // the parent actually enabled observability — `parentObservabilityOptions`
        // is populated from the builder's default `_observabilityOptions` even
        // when `.withObservability()` was never called, so spreading it
        // unconditionally would leak the parent's options into sub-agents whose
        // parent never opted in (the default once carried `verbosity: 'minimal'`
        // and silently muted them). Mirrors the guard in runtime-construction.ts.
        observabilityOptions: parentEnableObservability && parentObservabilityOptions
          ? { ...parentObservabilityOptions, logPrefix: childLogPrefix, emitConsole: false }
          : { logPrefix: childLogPrefix, emitConsole: false },
        contextProfile: parentContextProfile,
        enableCostTracking: parentEnableCostTracking,
        // Inherit the deterministic scenario so `test`-provider sub-agents are
        // scriptable (delays for cancellation tests, nested tool calls).
        testScenario: parentTestScenario,
        // G1: join the parent's EventBus so this sub-agent's lifecycle events
        // are observable on the parent's bus + trace bridge.
        sharedEventBus,
        // Thread the run's ChildDashboardRegistry down so that IF this child
        // itself spawns a grandchild (registerChildSpawn below), the
        // grandchild's dashboard is recorded into the SAME (root-originated)
        // registry rather than being silently dropped. Mirrors sharedEventBus.
        sharedChildDashboardRegistry,
        // ── Cross-cutting inheritance (2026-07-23) — a TRUE sub-agent runs under
        //    the parent's judgment + safety constraints, not rubber-stamped. The
        //    child builds its OWN RunEnvelope from these, so its answer is judged
        //    against the same contract / fabrication guard / grounding, and a
        //    gated tool it calls is refused rather than executed unattended.
        //    Approval is coerced to block INSIDE createLightRuntime (no durable
        //    store here → detach would strand the child).
        ...inheritedSafetyRails(deps),
        ...(childBudget.budgetLimits !== undefined ? { budgetLimits: childBudget.budgetLimits } : {}),
        ...(parentMaxCallsPerTool !== undefined ? { maxCallsPerTool: parentMaxCallsPerTool } : {}),
      });

      // Register proxied MCP tools + execute in one Effect scope. This whole
      // Effect is forked into the PARENT's fiber tree below.
      // B8-T5: nesting is opt-in. Children get spawn tools (and can therefore
      // sub-delegate) only when the parent EXPLICITLY set maxRecursionDepth and
      // the child is still below the cap. Default configs give children no spawn
      // tools — matching the documented behavior and keeping flat delegations
      // free of any nested-spawn side effects.
      // (`registerChildSpawn` is decided above, with the tool policy applied.)
      const needsProxy = proxyToRegister.length > 0 && parentToolServiceRef && !childHasNoTools;
      const registerSpawn = registerChildSpawn && !childHasNoTools;

      // D-2026-10-29-CHILD-COST: captures the child's run meter so a child
      // that FAILS (no result to read) still folds its full spend.
      const spendProbe = makeChildSpendProbe();
      // Minted here so the child's run scope carries the task id it executes.
      const childTaskId = generateTaskId();

      const childEffect = Effect.gen(function* () {
        const subEngine = yield* ExecutionEngine;
        yield* Effect.forEach(spendProbe.hooks, (h) => subEngine.registerHook(h), { discard: true });

        if (needsProxy || registerSpawn) {
          const subToolsMod = yield* Effect.promise(
            () => import("@reactive-agents/tools"),
          );
          const subTs =
            yield* (subToolsMod.ToolService as unknown as Context.Tag<
              unknown,
              {
                register: (
                  def: unknown,
                  handler: (
                    args: Record<string, unknown>,
                  ) => Effect.Effect<unknown, Error>,
                ) => Effect.Effect<unknown>;
              }
            >);

          if (needsProxy) {
            for (const toolDef of proxyToRegister) {
              // Proxy handler routes calls to the parent's live tool (MCP
              // connection or own handler), in the child's fiber.
              const proxyHandler = (
                args: Record<string, unknown>,
              ): Effect.Effect<unknown> =>
                (
                  parentToolServiceRef as {
                    execute: (p: {
                      toolName: string;
                      arguments: Record<string, unknown>;
                      agentId: string;
                      sessionId: string;
                    }) => Effect.Effect<unknown>;
                  }
                ).execute({
                  toolName: toolDef.name,
                  arguments: args,
                  agentId,
                  sessionId: `sub-${t.name}`,
                });
              yield* subTs.register(toolDef, proxyHandler);
            }
          }

          if (registerSpawn) {
            // Give the child its own spawn tools so it can sub-delegate. The
            // recursive buildSubAgentTask runs in the CHILD's fiber, where the
            // run scope's RunContext is childCtx — so a grandchild derives
            // at childCtx.depth + 1 and the recursion cap advances honestly.
            // Same `allowedModels` as the parent: the model list is one policy.
            const childHandlers = makeSpawnHandlers({
              buildSubAgentTask: (childArgs, childShared) =>
                buildSubAgentTask(
                  childArgs,
                  {
                    ...deps,
                    parentBudgetLimits: childBudget.budgetLimits,
                    // A read-only child's own children stay read-only.
                    ...(access === "read-only" ? { subAgentToolPolicy: { ...subAgentToolPolicy, access } } : {}),
                  },
                  childShared,
                ),
              ...(allowedModels !== undefined ? { allowedModels } : {}),
            });
            if (childSpawnToolNames.includes("spawn-agent")) {
              yield* subTs.register(
                subToolsMod.createSpawnAgentTool(allowedModels),
                childHandlers.spawnHandler,
              );
            }
            if (childSpawnToolNames.includes("spawn-agents")) {
              yield* subTs.register(
                subToolsMod.createSpawnAgentsTool(allowedModels),
                childHandlers.spawnAgentsHandler,
              );
            }
          }
        }

        const taskObj: Task = {
          id: childTaskId,
          agentId: Schema.decodeSync(AgentId)(agentId),
          type: "query" as const,
          input: { question: t.task },
          priority: "medium" as const,
          status: "pending" as const,
          // G1/T3b: stamp parentAgentId + the child's RunContext so the child's
          // AgentStarted/AgentCompleted (published on the shared bus) are
          // attributable to this parent and correlated in the trace tree.
          metadata: {
            tags: [],
            context: { parentAgentId, runContext: childCtx },
          },
          createdAt: new Date(),
        };
        const execResult = yield* subEngine.execute(taskObj);
        // Capture the child's own dashboard data (console printing already
        // suppressed via observabilityOptions.emitConsole:false above) so the
        // PARENT can roll it up into its single end-of-run print instead of
        // this child ever flushing/printing its own — this is the fix for the
        // "sub-agent prints its own dashboard mid-stream" defect.
        const childObsOpt = yield* Effect.serviceOption(ObservabilityService);
        const childDashboard =
          childObsOpt._tag === "Some" ? yield* childObsOpt.value.getDashboardData() : undefined;
        return { execResult, childDashboard };
      }).pipe(
        Effect.provide(subRuntime),
      );
      // startChildRun gives the child its run scope: it carries the child's
      // RunContext (a nested spawn derives from it) and task id. `inherit`
      // slots (file root, document store) keep the parent's value; `reset`
      // slots (tool stores, stream sink, resume/approval state, model override,
      // sub-agent registry) start fresh, so child tokens never reach the
      // parent's AgentStream (child progress reaches it only as wrapped
      // SubAgentActivity via the bus). The run controller is the child's own,
      // layered over the parent's (child-run.ts).

      // Dispatch/completion framing — previously a logged "▶ delegate → name" /
      // "◀ name ✓/✗ …" delimiter pair emitted via the PARENT's logger. That
      // pair is now superseded by the live status renderer's collapsed
      // sub-agent line (Task 7, observability unified run-tree): in TTY/status
      // mode the renderer tracks the shared EventBus's AgentStarted/
      // AgentCompleted events directly into a one-line, live-updating summary
      // per sub-agent, rather than the parent's logger emitting a separate
      // delimiter pair around the child's block.

      // Fork into the PARENT's fiber tree: parent interruption reaches the
      // child. `Fiber.await` returns an Exit, so a child FAILURE is contained
      // here and mapped to a structured result — it never cascades.
      const started = yield* startChildRun({
        name: t.name,
        task: t.task,
        taskId: String(childTaskId),
        context: childCtx,
        effect: childEffect,
      });
      const settle = Effect.gen(function* () {
      const exit = yield* started.fiber.await;

      if (Exit.isSuccess(exit)) {
        const { execResult: result, childDashboard } = exit.value;
        // W5.4 budget inheritance: a delegated child's LLM spend folds into
        // the PARENT's ambient run-scoped meter. The child executes on a light
        // runtime whose LLM path never calls `addRunSpend`, so without this
        // fold the run meter under-counts by the full child spend (measured:
        // parent-only 508 while the child added 224) and `.withBudget()`
        // silently under-enforces on any delegating run: the double-spend
        // the Wave-5 lift metric targets. The fold lands on the ambient meter
        // the parent's `armRunBudget` armed (every run arms one). The child's
        // prompt/completion split and call count ride along (its
        // result reports them from ITS OWN run meter), so the parent's
        // inputTokens/outputTokens/llmCalls include the child exactly once.
        // `foldChildMeter` is the one fold for both exits (failure below).
        const reported = spendOfChildResult(result?.metadata);
        yield* foldChildMeter(result?.success === false ? failedChildSpend(reported) : reported);
        const delegatedToolsUsed = extractDelegatedToolsUsed(result);
        // Wave C.2 — carry the child's run-scoped ledger back to the parent,
        // stamped `sub-agent:<name>` so the parent's kernel merges it under this
        // child's provenance. `mergePassLedger` re-bases the child's seqs from 0
        // and preserves any deeper `sub-agent:*` stamps a grandchild already set.
        // Empty child ledger ⇒ omit the field (a `test`-provider child records
        // nothing), so a childless run is byte-identical.
        const childRunLedger = extractChildRunLedger(result);
        const stampedChildLedger =
          childRunLedger && childRunLedger.length > 0
            ? mergePassLedger(undefined, childRunLedger, `sub-agent:${t.name}`)
            : undefined;
        // Record the child's dashboard into the SPAWNING agent's own ambient
        // registry — the same registry the root created (and threaded down to
        // every descendant via `sharedChildDashboardRegistry`, mirroring how
        // `sharedEventBus` propagates). `Effect.serviceOption` degrades to a
        // no-op when absent (e.g. observability off, or a test that doesn't
        // wire the registry) rather than failing the spawn.
        if (childDashboard !== undefined) {
          const registryOpt = yield* Effect.serviceOption(ChildDashboardRegistry);
          if (registryOpt._tag === "Some") {
            yield* registryOpt.value.record({
              name: t.name,
              data: childDashboard,
              ...(spawningAgentName !== undefined ? { parentName: spawningAgentName } : {}),
            });
          }
        }
        const raw: SubAgentRawResult = {
          output: String(result.output ?? ""),
          success: result.success,
          tokensUsed: result.metadata.tokensUsed,
          stepsCompleted: result.metadata.stepsCount ?? 0,
          delegatedToolsUsed:
            delegatedToolsUsed.length > 0 ? delegatedToolsUsed : undefined,
          ...(stampedChildLedger ? { childRunLedger: stampedChildLedger } : {}),
          completionEnvelope: childCompletionEnvelope(result),
          // NOTE: `childDashboard` deliberately does NOT ride on `raw` — the
          // registry `record()` above is its ONLY transport. `raw` becomes the
          // `SubAgentResult` the model sees serialized in its observation, so a
          // DashboardData blob here would leak phases/tools/alerts/entropyTrace
          // straight into the LLM's context (and the tool cache) for free.
        };

        const finalized = toolsMod.finalizeSubAgentResult({ name: t.name }, raw);
        return withNote(withSubAgentToolNote(finalized, toolResolution), requestNote);
      }

      // Failure or interruption — contained, never rethrown to the parent.
      // Wave 5.3 review fix: a crashed child must still stamp an envelope
      // (failed), or the parent join sees nothing and can claim `completed`
      // over the hardest failures — the exact laundering the join exists to
      // prevent.
      const cause = exit.cause;
      const summary = Exit.isInterrupted(exit)
        ? "Sub-agent was interrupted before completion"
        : `Sub-agent failed: ${String(cause)}`;
      // D-2026-10-29-CHILD-COST: fold the failed child's full meter (tokens,
      // cost, in/out, llmCalls) through the same fold as the success branch.
      const failedSpend = yield* foldChildMeter(failedChildSpend(spendProbe.read()));
      const failed = {
        subAgentName: t.name,
        success: false,
        summary,
        tokensUsed: failedSpend.tokens,
        stepsCompleted: 0,
        completionStatus: "failed",
      } satisfies SubAgentResult;
      return withNote(withSubAgentToolNote(failed, toolResolution), requestNote);
      });
      return {
        childId: started.id,
        handle: started.handle,
        await: Effect.map(settle, (result): SubAgentResult => ({ ...result, childId: started.id })),
      };
    });
