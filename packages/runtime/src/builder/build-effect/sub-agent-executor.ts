/**
 * Sub-agent task executor: starts an isolated sub-agent for a delegated task
 * and hands back its handle and a never-failing `await`. Used by both
 * spawnHandler (single) and spawnAgentsHandler (batch), by background spawn
 * (`background-spawn.ts`) and by a child's own nested spawn tools.
 *
 * This file is the orchestration: the depth guard and strict-ceiling
 * reservation, the parent's tool listing, the child's persona and system
 * prompt, the `createLightRuntime` invocation, proxy and nested-spawn tool
 * registration, and the fork into the parent's fiber tree. The pieces with
 * their own seams live beside it:
 *   - `sub-agent-tool-surface.ts`: which tools the child gets (allowlist,
 *     required tools, tools-off, refusals).
 *   - `sub-agent-settle.ts`: the child's exit mapped to a `SubAgentResult`,
 *     with spend, ledger and dashboard carried back to the parent.
 *   - `sub-agent-result-extract.ts`: guarded reads off the child's result.
 *   - `child-spend-probe.ts`, `sub-agent-strict-budget.ts`: spend folding and
 *     the strict cost ceiling across delegation.
 *
 * B8-T4 (2026-07-20): the child no longer runs on a DETACHED root fiber
 * (`await Effect.runPromise(subEffect)`). `buildSubAgentTask` returns an
 * Effect that forks the child into the PARENT's fiber tree (`Effect.forkScoped`
 * + `Fiber.await`) on the parent's shared service stack. Interrupting the parent
 * therefore reaches in-flight children (real cancellation), and a FAILED child
 * surfaces as `SubAgentResult{success:false}`: `Fiber.await` returns an `Exit`,
 * so a child failure can never cascade to fail the parent.
 */

import { Effect, type Context, Scope, Schema } from "effect";
import type { Task, RunContext } from "@reactive-agents/core";
import {
  generateTaskId,
  AgentId,
  EventBus,
  TrustGrantStore,
  rootContext,
  childContext,
} from "@reactive-agents/core";
import { currentRunContext, getRunSlot } from "@reactive-agents/core/internal/run-scope";
import {
  childAgentsSlot,
  buildContinuationSeed,
  extractChildError,
  stripContinuationPrefixes,
  type ChildAgentHandle,
  type ChildContinuationRunner,
  type ContinueChildResult,
} from "../../child-agents.js";
import { SESSION_MESSAGES_CONTEXT_KEY } from "../../agent/session-run-options.js";
import type { KernelMessage } from "@reactive-agents/reasoning";
import { startChildRun } from "./child-run.js";
import type { TestTurn } from "@reactive-agents/llm-provider";
import type { ToolService } from "@reactive-agents/tools";
import { backgroundNextStep, currentFileRoot, MANAGE_AGENTS_TOOL_NAME, SPAWN_AGENTS_TOOL_NAME, SPAWN_AGENT_TOOL_NAME } from "@reactive-agents/tools";
import { ObservabilityService, ChildDashboardRegistry } from "@reactive-agents/observability";

import { buildSubAgentLogPrefix } from "./log-prefix.js";
import { resolveChildBudget } from "./sub-agent-strict-budget.js";
import { makeChildSpendProbe, failedChildSpend } from "./child-spend-probe.js";
import { subAgentCorrelationId, subAgentMemoryId } from "./sub-agent-memory-id.js";
import {
  inheritableParentTools,
  inheritedChildFocusedTools,
  mcpAwarePolicyGate,
  parentAllowsMcpServer,
  parentAllowsMcpTool,
  policyAllowsMcpServer,
  type ParentToolSurface,
} from "./sub-agent-inherited-tools.js";
import { matchLazyMCPServers, subAgentToolUniverse } from "./sub-agent-tool-names.js";
import {
  isToolNegatedInText,
  resolveChildToolSurface,
  selectProxiedToolsForChild,
  type ParentMcpToolDef,
} from "./sub-agent-tool-surface.js";
import { resolveFinishedChildStatus } from "./sub-agent-result-extract.js";
import { settleChild } from "./sub-agent-settle.js";
import { adaptToolHandler } from "./tool-handler.js";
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
  SubAgentToolAccess,
} from "@reactive-agents/tools";
import {
  accessGate,
  allOf,
  composeCharterPrompt,
  isReadOnlyAccessDef,
  rewriteLoadMcpServerResult,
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
import type { ContextProfile } from "@reactive-agents/reasoning";
import { makeSpawnHandlers, withManageAgents } from "./spawn-handlers.js";
import { startBackgroundSubAgent } from "./background-spawn.js";
import {
  refusedSpawnResult,
  toolPolicyGate,
  type SubAgentToolPolicy,
} from "./sub-agent-delegation-policy.js";
import {
  narrowChildToolPolicy,
  narrowChildTrustGrantStore,
} from "./sub-agent-trust-narrowing.js";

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
  /** Logical child id to reuse in place when continuing a finished sub-agent. */
  continueId?: string;
  /** True when invoked from `manage-agents continue` to re-evaluate tool requirements. */
  isContinuation?: boolean;
  /** Follow-up message from `manage-agents continue`, used to drop explicitly negated tools. */
  followUpMessage?: string;
  /** Continuation only: prior thread + follow-up seeded as session messages (byte-stable prefix). */
  continuationSeed?: readonly KernelMessage[];
  /** Continuation only: prior scratchpad entries rehydrated into the child's run scope. */
  continuationScratchpad?: Readonly<Record<string, string>>;
}

/**
 * The parent's ToolService as a sub-agent reads it: it lists the parent's tools
 * (to proxy MCP and own tools into the child), optionally hydrates registered
 * lazy MCP servers on demand, and executes proxied calls.
 */
export type ParentToolService = Pick<
  Context.Tag.Service<typeof ToolService>,
  "listTools" | "execute" | "listLazyMCPServers" | "hydrateLazyMCPServer"
>;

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
  /** Parent's approval policy as `resolveApprovalPolicy` returns it, judge settings included (child mode: buildLightRuntimeConfig). */
  readonly parentApprovalPolicy?: import("../types.js").ApprovalPolicyConfig;
  /** Parent's runtime tool policy (posture, rules, egress, trustGrantStore) — narrowed monotonically onto every child. */
  readonly parentToolPolicy?: import("../../runtime-policy-layer.js").RuntimeToolPolicyOptions;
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
  /** `.withDynamicSubAgents({ timeoutMs })`: blocking spawn tool timeout, also for a child's own spawn tools. */
  readonly spawnTimeoutMs?: number;
  /** `.withDynamicSubAgents({ maxConcurrentBackground })`: cap on concurrent background sub-agents per run. */
  readonly maxConcurrentBackground?: number;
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
  readonly getParentToolService: () => ParentToolService | null;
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

/**
 * The tool policy a child runs under, for both sub-agent kinds: the parent's
 * policy narrowed by `access`, with the parent's TrustGrantStore (the ambient
 * one, else the policy's own) narrowed to the child's `permits` and workspace.
 */
export const deriveChildToolPolicy = (
  parentToolPolicy: ParentSafetyRails["parentToolPolicy"],
  access: SubAgentToolAccess,
  permits: ((name: string) => boolean) | undefined,
) =>
  Effect.gen(function* () {
    const ambientStore = yield* Effect.serviceOption(TrustGrantStore);
    const parentGrantStore = ambientStore._tag === "Some" ? ambientStore.value : parentToolPolicy?.trustGrantStore;
    const workspaceRoot = yield* currentFileRoot;
    const childBasePolicy = narrowChildToolPolicy(parentToolPolicy, { access });
    const trustGrantStore =
      parentGrantStore !== undefined
        ? narrowChildTrustGrantStore(parentGrantStore, {
            ...(childBasePolicy?.posture !== undefined ? { childPosture: childBasePolicy.posture } : {}),
            access,
            ...(permits !== undefined ? { permits } : {}),
            ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
          })
        : undefined;
    return narrowChildToolPolicy(parentToolPolicy, {
      access,
      ...(trustGrantStore !== undefined ? { trustGrantStore } : {}),
    });
  });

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
    // `childContext` when IT was spawned), so its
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

    const agentId = subAgentCorrelationId(t.name, childCtx.runId);
    const persona: AgentPersona | undefined =
      t.role || t.instructions || t.tone
        ? { role: t.role, instructions: t.instructions, tone: t.tone }
        : undefined;

    // Developer tool policy (`withDynamicSubAgents({ tools })`), extended for
    // MCP server patterns (`<server>` / `<server>/*`). Computed ahead of lazy
    // hydration so denied MCP servers are never connected.
    const policyGate = mcpAwarePolicyGate(toolPolicyGate(subAgentToolPolicy), subAgentToolPolicy);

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
    const parentToolService = getParentToolService();
    const applyListedTools = (defs: ReadonlyArray<ParentMcpToolDef>): void => {
      parentListedDefs = defs;
      parentMcpToolDefs = defs.filter(
        (m) =>
          (m.source === "mcp" || m.name?.includes("/")) &&
          parentAllowsMcpTool(m.name, parentToolSurface),
      );
      if (parentToolSurface !== undefined) {
        parentOwnToolDefs = inheritableParentTools(defs, parentToolSurface);
      } else {
        parentOwnToolDefs = defs.filter((d) => d.name === "load_mcp_server");
      }
    };
    if (
      parentToolService &&
      (mcpServers.length > 0 ||
        parentToolSurface !== undefined ||
        parentToolService.listLazyMCPServers !== undefined)
    ) {
      const listed = yield* Effect.either(parentToolService.listTools());
      if (listed._tag === "Right") {
        applyListedTools(listed.right);
        childToolNamesKnown = true;

        // Auto-hydrate registered lazy MCP servers referenced in `t.tools`,
        // strictly within parent allowedTools and subAgentToolPolicy ceilings.
        if (
          t.tools !== undefined &&
          t.tools.length > 0 &&
          parentToolService.listLazyMCPServers !== undefined &&
          parentToolService.hydrateLazyMCPServer !== undefined
        ) {
          const lazyListed = yield* Effect.either(parentToolService.listLazyMCPServers());
          if (lazyListed._tag === "Right" && lazyListed.right.length > 0) {
            const loadedServers = new Set<string>();
            for (const def of parentMcpToolDefs) {
              const slash = def.name.indexOf("/");
              if (slash > 0) loadedServers.add(def.name.slice(0, slash));
            }
            const currentUniverse = subAgentToolUniverse([
              ...parentMcpToolDefs.map((m) => m.name),
              ...parentOwnToolDefs.map((m) => m.name),
            ]);
            const toHydrate = matchLazyMCPServers(
              t.tools,
              lazyListed.right,
              loadedServers,
              currentUniverse,
            ).filter((m) =>
              m.isServerScope
                ? parentAllowsMcpServer(m.serverName, parentToolSurface) &&
                  policyAllowsMcpServer(m.serverName, subAgentToolPolicy)
                : m.explicitToolNames.some(
                    (tn) =>
                      parentAllowsMcpTool(tn, parentToolSurface) &&
                      (policyGate === undefined || policyGate(tn)),
                  ),
            );
            let hydratedAny = false;
            for (const match of toHydrate) {
              const res = yield* Effect.either(
                parentToolService.hydrateLazyMCPServer(match.serverName, {
                  agentId,
                  sessionId: `sub-${t.name}`,
                }),
              );
              if (res._tag === "Right") hydratedAny = true;
            }
            if (hydratedAny) {
              const refreshed = yield* Effect.either(parentToolService.listTools());
              if (refreshed._tag === "Right") applyListedTools(refreshed.right);
            }
          }
        }
      }
      // Left ⇒ parent tools unavailable — sub-agent gets built-ins only.
    }
    const proxiedToolDefs = [...parentMcpToolDefs, ...parentOwnToolDefs];

    // Tool access (`tools.access`, tightened by the spawn call) combined with
    // `policyGate`: `undefined` when neither restricts. A denied tool is not
    // registered in the child at all.
    const access = tightenAccess(subAgentToolPolicy?.access, t.access);
    const readOnlyGate = accessGate(access, parentListedDefs);
    const negatedGate =
      t.followUpMessage !== undefined
        ? (name: string) => !isToolNegatedInText(t.followUpMessage!, name)
        : undefined;
    const gate = allOf(allOf(policyGate, readOnlyGate), negatedGate);
    const permits = (name: string): boolean => gate === undefined || gate(name);
    const proxyToRegister = proxiedToolDefs.filter((m) => permits(m.name));
    const scopedMcpDefs = parentMcpToolDefs.filter((m) => permits(m.name));

    // Delegation the child is actually given: nesting is opt-in (an explicit
    // `maxRecursionDepth` below the cap) and the policy must permit the tool.
    // A child is only ever told about delegation tools it really has.
    const nestingOpen = maxRecursionDepth !== undefined && childCtx.depth < maxDepth;
    const childSpawnToolNames = nestingOpen
      ? withManageAgents(([SPAWN_AGENT_TOOL_NAME, SPAWN_AGENTS_TOOL_NAME] as const).filter(permits), permits)
      : [];
    const registerChildSpawn = childSpawnToolNames.length > 0;

    // The child's tool surface: allowlist, required tools, tools-off, or a
    // refusal when the request leaves nothing usable (sub-agent-tool-surface.ts).
    const outcome = yield* resolveChildToolSurface({
      task: t,
      toolsMod,
      parentToolSurface,
      proxiedToolDefs,
      parentMcpToolDefs,
      parentOwnToolDefs,
      childToolNamesKnown,
      policyGate,
      readOnlyGate,
      gate,
      proxyToRegister,
      scopedMcpDefs,
      childSpawnToolNames,
    });
    if (outcome.refused !== undefined) return refused(outcome.refused);
    const { toolResolution, requestNote, childAllowed, childHasNoTools, subRequiredTools } = outcome.surface;
    const proxiedForChild = selectProxiedToolsForChild({
      proxyToRegister,
      explicitTools: t.tools,
      childAllowed,
    });

    // The child's charter names its real, final tool set (never the offered one).
    const composedSystemPrompt = buildSubAgentSystemPrompt(
      persona,
      composeCharterPrompt({
        parentName: spawningAgentName ?? deps.parentName ?? parentAgentId,
        childTask: t.task,
        toolNames: childHasNoTools
          ? []
          : (childAllowed ?? [...proxiedForChild.map((m) => m.name), ...childSpawnToolNames]),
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
        proxiedToolCount: childHasNoTools ? 0 : proxiedForChild.length,
        hasSpawnTools: registerChildSpawn && !childHasNoTools,
      }),
    );
    const childToolPolicy = yield* deriveChildToolPolicy(deps.parentToolPolicy, access, permits);

    const subRuntime = createLightRuntime({
      agentId,
      // `agentId` is uniquified for correlation (`sub-<name>-<8 hex>`), which is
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
      focusedTools: childHasNoTools ? undefined : inheritedChildFocusedTools({ parentSurface: parentToolSurface, childAllowed, explicitTools: t.tools }),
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
      ...(childToolPolicy !== undefined ? { toolPolicy: childToolPolicy } : {}),
      ...(childBudget.budgetLimits !== undefined ? { budgetLimits: childBudget.budgetLimits } : {}),
      ...(parentMaxCallsPerTool !== undefined ? { maxCallsPerTool: parentMaxCallsPerTool } : {}),
    });

    const proxyService = proxiedForChild.length > 0 && !childHasNoTools ? parentToolService : null;
    const registerSpawn = registerChildSpawn && !childHasNoTools;

    // D-2026-10-29-CHILD-COST: captures the child's run meter so a child
    // that FAILS (no result to read) still folds its full spend.
    const spendProbe = makeChildSpendProbe();
    // Minted here so the child's run scope carries the task id it executes.
    const childTaskId = generateTaskId();

    const childEffect = Effect.gen(function* () {
      const subEngine = yield* ExecutionEngine;
      yield* Effect.forEach(spendProbe.hooks, (h) => subEngine.registerHook(h), { discard: true });

      if (proxyService || registerSpawn) {
        const subToolsMod = yield* Effect.promise(
          () => import("@reactive-agents/tools"),
        );
        const subTs = yield* subToolsMod.ToolService;

        if (proxyService) {
          const registeredProxyNames = new Set(proxiedForChild.map((d) => d.name));
          const registerProxyTool = (toolDef: ParentMcpToolDef): Effect.Effect<void, unknown> => {
            const proxyHandler = (args: Record<string, unknown>) =>
              Effect.gen(function* () {
                const res = yield* proxyService.execute({
                  toolName: toolDef.name,
                  arguments: args,
                  agentId,
                  sessionId: `sub-${t.name}`,
                });
                if (toolDef.name === "load_mcp_server") {
                  const refreshed = yield* Effect.either(proxyService.listTools());
                  if (refreshed._tag === "Right") {
                    const rewritten = rewriteLoadMcpServerResult(res, args, refreshed.right, (candidate) =>
                      parentAllowsMcpTool(candidate.name, parentToolSurface) &&
                      (policyGate === undefined || policyGate(candidate.name)) &&
                      (negatedGate === undefined || negatedGate(candidate.name)) &&
                      (access !== "read-only" || isReadOnlyAccessDef(candidate)),
                    );
                    const admittedNames = new Set(rewritten.admittedTools);
                    for (const candidate of rewritten.admittedDefs) {
                      if (admittedNames.has(candidate.name) && !registeredProxyNames.has(candidate.name)) {
                        registeredProxyNames.add(candidate.name);
                        yield* Effect.either(registerProxyTool(candidate));
                      }
                    }
                    return rewritten.rewrittenResult;
                  }
                }
                return res;
              });
            const effectiveDef: ParentMcpToolDef =
              access === "read-only" && toolDef.mutatesExternalState === undefined && (toolDef.source === "mcp" || toolDef.name.includes("/"))
                ? { ...toolDef, mutatesExternalState: false }
                : toolDef;
            return subTs.register(effectiveDef, adaptToolHandler(proxyHandler));
          };
          for (const toolDef of proxiedForChild) {
            yield* registerProxyTool(toolDef);
          }
        }

        if (registerSpawn) {
          // Give the child its own spawn tools so it can sub-delegate. The
          // recursive buildSubAgentTask runs in the CHILD's fiber, where the
          // run scope's RunContext is childCtx — so a grandchild derives
          // at childCtx.depth + 1 and the recursion cap advances honestly.
          // Same `allowedModels` as the parent: the model list is one policy.
          const childDeps: SubAgentExecutorDeps = {
            ...deps,
            parentBudgetLimits: childBudget.budgetLimits,
            ...(childToolPolicy !== undefined ? { parentToolPolicy: childToolPolicy } : {}),
            // A read-only child's own children stay read-only.
            ...(access === "read-only" ? { subAgentToolPolicy: { ...subAgentToolPolicy, access } } : {}),
          };
          const childHandlers = makeSpawnHandlers({
            buildSubAgentTask: (childArgs, childShared) => buildSubAgentTask(childArgs, childDeps, childShared),
            // The child's own background children live in the child's own registry.
            startBackgroundSubAgent: (childArgs, childShared) => startBackgroundSubAgent(childArgs, childDeps, childShared),
            ...(allowedModels !== undefined ? { allowedModels } : {}),
          });
          const childSpawnOptions = deps.spawnTimeoutMs !== undefined ? { timeoutMs: deps.spawnTimeoutMs } : {};
          if (childSpawnToolNames.includes(SPAWN_AGENT_TOOL_NAME)) {
            yield* subTs.register(
              subToolsMod.createSpawnAgentTool(allowedModels, childSpawnOptions),
              adaptToolHandler(childHandlers.spawnHandler),
            );
          }
          if (childSpawnToolNames.includes(SPAWN_AGENTS_TOOL_NAME)) {
            yield* subTs.register(
              subToolsMod.createSpawnAgentsTool(allowedModels, childSpawnOptions),
              adaptToolHandler(childHandlers.spawnAgentsHandler),
            );
          }
          if (childSpawnToolNames.includes(MANAGE_AGENTS_TOOL_NAME)) {
            yield* subTs.register(subToolsMod.createManageAgentsTool(), adaptToolHandler(childHandlers.manageAgentsHandler));
          }
        }
      }

      const continuedFrom =
        typeof t.continueId === "string" && t.continueId.length > 0
          ? t.continueId
          : undefined;
      const isContinuation = t.isContinuation === true || continuedFrom !== undefined;
      const taskObj: Task = {
        id: childTaskId,
        agentId: Schema.decodeSync(AgentId)(agentId),
        type: "query" as const,
        input: { question: t.continuationSeed !== undefined ? (t.followUpMessage ?? t.task) : t.task },
        priority: "medium" as const,
        status: "pending" as const,
        // G1/T3b: stamp parentAgentId + the child's RunContext so the child's
        // AgentStarted/AgentCompleted (published on the shared bus) are
        // attributable to this parent and correlated in the trace tree.
        metadata: {
          tags: [],
          context: {
            parentAgentId,
            runContext: childCtx,
            ...(continuedFrom !== undefined ? { continuedFrom } : {}),
            ...(t.continuationSeed !== undefined ? { [SESSION_MESSAGES_CONTEXT_KEY]: t.continuationSeed } : {}),
            ...(isContinuation ? { isContinuation: true } : {}),
          },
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
    // Fork into the parent's fiber tree via startChildRun (own run scope &
    // controller layered over parent; failures contained in settleChild).
    const registry = yield* getRunSlot(childAgentsSlot);
    const resolvedProvider = parentProvider ?? "test";
    const resolvedModel = t.model ?? subAgentModel ?? parentModel;
    const continueRunner: ChildContinuationRunner = ({ child, snapshot, message, background, continuedFrom }) =>
      Effect.gen(function* () {
        // Keep the child's ORIGINAL static task (so its charter/system prompt is
        // unchanged) and replay its exact prior thread as the session seed; the
        // follow-up is the final user turn. No text flattening.
        const rootTask = stripContinuationPrefixes(snapshot.originalTask ?? child.task);
        const seed = buildContinuationSeed(rootTask, snapshot, message);
        // Reset/re-evaluate prior tool restrictions when continuing a failed/partial
        // child or when the follow-up switches strategy (e.g., negating an MCP server):
        // drop negated tools, or widen back to undefined so the child inherits the
        // parent's permitted surface without stale requirements.
        let nextTools = t.tools;
        if (child.status === "failed" || child.status === "partial") {
          nextTools = undefined;
        } else if (nextTools !== undefined && nextTools.length > 0) {
          const kept = nextTools.filter((tn) => !isToolNegatedInText(message, tn));
          nextTools = kept.length === 0 || kept.length < nextTools.length ? undefined : kept;
        }
        const continuationArgs: SubAgentTaskArgs = {
          ...t,
          name: child.name,
          task: rootTask,
          continuationSeed: seed.messages,
          ...(snapshot.scratchpadEntries !== undefined ? { continuationScratchpad: snapshot.scratchpadEntries } : {}),
          tools: nextTools,
          continueId: continuedFrom,
          isContinuation: true,
          followUpMessage: message,
          ...(snapshot.model !== undefined ? { model: snapshot.model } : {}),
        };
        if (background) {
          const lifetime = registry.lifetime();
          const nextStarted = yield* startSubAgentTask(continuationArgs, deps, runtimeShared).pipe(
            Effect.provideService(Scope.Scope, lifetime),
          );
          const nextId = nextStarted.childId;
          if (nextId === undefined) {
            const refused = yield* nextStarted.await;
            const status = resolveFinishedChildStatus(undefined, refused);
            const err = extractChildError({ status, result: refused });
            return {
              ok: true,
              id: continuedFrom,
              name: child.name,
              status,
              childState: status,
              continued: true,
              continuedFrom,
              result: refused,
              ...(err !== undefined ? { error: err } : {}),
            } satisfies ContinueChildResult;
          }
          registry.expectBackground(nextId);
          yield* Effect.forkIn(
            Effect.map(nextStarted.await, () => undefined),
            lifetime,
          );
          return {
            ok: true,
            id: nextId,
            name: child.name,
            status: "running",
            childState: "running",
            continued: true,
            continuedFrom,
            next: backgroundNextStep(nextId),
          } satisfies ContinueChildResult;
        }
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const nextStarted = yield* startSubAgentTask(continuationArgs, deps, runtimeShared);
            const result = yield* nextStarted.await;
            const ended = nextStarted.handle?.status();
            const nextId = nextStarted.childId ?? continuedFrom;
            const recorded = registry.getFinished(nextId);
            const status = recorded?.status ?? resolveFinishedChildStatus(ended, result);
            const finalResult = recorded?.result ?? result;
            const err = extractChildError({ status, ...(recorded?.error !== undefined ? { error: recorded.error } : {}), result: finalResult });
            return {
              ok: true,
              id: nextId,
              name: child.name,
              status,
              childState: status,
              continued: true,
              continuedFrom,
              result: finalResult,
              ...(err !== undefined ? { error: err } : {}),
            } satisfies ContinueChildResult;
          }),
        );
      });

    const started = yield* startChildRun({
      name: t.name,
      task: t.task,
      taskId: String(childTaskId),
      correlationId: agentId,
      ...(t.continueId !== undefined ? { registryId: t.continueId } : {}),
      context: childCtx,
      effect: childEffect,
      snapshotMeta: {
        systemPrompt: composedSystemPrompt,
        ...(childAllowed !== undefined ? { toolNames: childAllowed } : {}),
        ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
        provider: resolvedProvider,
      },
      continueRunner,
      ...(t.continuationScratchpad !== undefined ? { initialScratchpadEntries: t.continuationScratchpad } : {}),
    });
    let capturedFailureReason: string | undefined;
    let capturedTerminatedBy: string | undefined;
    const settle = settleChild({
      name: t.name,
      fiber: started.fiber,
      spendProbe,
      releaseReservation: childBudget.release,
      spawningAgentName,
      toolResolution,
      requestNote,
      finalizeSubAgentResult: toolsMod.finalizeSubAgentResult,
      onFailureReason: (reason) => { capturedFailureReason = reason; },
      onTerminatedBy: (tb) => { capturedTerminatedBy = tb; },
    });
    return {
      childId: started.id,
      handle: started.handle,
      // Interrupted while waiting (a background child stopped at run end): fold what the child spent so far.
      await: Effect.map(
        Effect.onInterrupt(settle, () => spendProbe.fold(failedChildSpend(spendProbe.read()), childBudget.release)),
        (result): SubAgentResult => {
          const ended = started.handle.status();
          const status = resolveFinishedChildStatus(ended, result, capturedFailureReason);
          const err = extractChildError({
            status,
            ...(capturedFailureReason !== undefined ? { error: capturedFailureReason } : {}),
            ...(capturedTerminatedBy !== undefined ? { terminatedBy: capturedTerminatedBy } : {}),
            result,
          });
          registry.finish({
            id: started.id,
            name: t.name,
            task: t.task,
            status,
            ...(err !== undefined ? { error: err } : {}),
            ...(capturedTerminatedBy !== undefined ? { terminatedBy: capturedTerminatedBy } : {}),
            result: { ...result, childId: started.id },
            startedAt: started.handle.startedAt,
            finishedAt: Date.now(),
            attemptRunId: childCtx.runId,
            ...(t.continueId !== undefined ? { continuedFrom: t.continueId } : {}),
            snapshot: registry.getSnapshot(started.id),
          });
          return { ...result, childId: started.id };
        },
      ),
    };
  });
