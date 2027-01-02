/**
 * GatewayProcessManager
 *
 * Owns the lifecycle of all active gateway agents:
 *   - On create / activate  → start (or restart) the agent's process
 *   - On pause / delete     → stop the process
 *   - On server boot        → re-hydrate all active agents from DB
 *
 * Each "process" is an in-Cortex scheduled runner — no separate OS process.
 * The agent is built once, then a minute-tick loop fires it on schedule.
 * Between cron fires the agent sits idle (no tokens consumed).
 */

import { Effect } from "effect";
import { ManagedIntervalScheduler, createScopedScheduleRegistry, type ScopedScheduleRegistry } from "./cortex-scheduler.js";
import { cortexLog, formatErrorDetails } from "../cortex-log.js";
import type { Database } from "bun:sqlite";
import { getGatewayAgents, getGatewayAgent, upsertRun, updateRunStats } from "../db/queries.js";
import { getEnabledMcpConfigsByIds } from "../db/mcp-queries.js";
import { structuredOutputExtractedEvent } from "./structured-output-event.js";
import { storeRunReceipt } from "./run-receipt.js";
import { runCostSettled } from "./run-cost-settled.js";
import { parseCortexAdditionalRoots } from "./cortex-additional-roots.js";
import {
  coerceTaskContextRecord,
  normalizeCortexAgentConfig,
  parseCortexShellOptions,
  parseCortexSkillsConfig,
  parseDocumentSpecs,
  type CortexAgentToolEntry,
  type CortexDynamicSubAgentsConfig,
  type CortexMetaToolsConfig,
  type CortexObservabilityConfig,
} from "./cortex-agent-config.js";
import { CortexIngestService } from "./ingest-service.js";
import type { Layer } from "effect";
import { generateTaskId } from "@reactive-agents/core";
import { buildCortexAgent, type BuildCortexAgentParams, type MCPServerConfig } from "./build-cortex-agent.js";
import { parseCortexJudgmentConfig } from "./cortex-judgment.js";
import { durableApprovals } from "./durable-approvals.js";
import { effectiveApprovalPolicy } from "./approval-policy.js";
import { effectiveDurableRuns } from "./durable-default.js";
import {
  buildToolPosturePolicy,
  resolveToolPosture,
  resolveToolPostureBundle,
  toolPostureRunOption,
  type ToolPostureBundle,
} from "./tool-posture.js";
import { resolveTemplate, unresolvedMessage, type VariableDef } from "./resolve-template.js";
import { runtimeScopes } from "./global-variables.js";
import { parseCortexGatewayConfig } from "./channel-config.js";
import { GatewayChannelHost } from "./gateway-channel-host.js";
import { readStoredEgress, readStoredTierProfile } from "./autonomics-policy.js";
import { resolveBotDynamicSubAgents } from "./autonomics-config.js";
import { buildBotDelegationSystemLines } from "./bot-delegation-prompt.js";
import { emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import { shellLeaseForBuild, type RunShellCredentials, type ShellLease } from "./run-shell-lease.js";
import { withSettingsVerifyCommand } from "./verify-command.js";
import { buildGatewayFleetTool, withCortexToolName, type GatewayFleetTool } from "./gateway-fleet-tool.js";
import type { CortexOpDeps } from "../ops/types.js";
import { settingsFastOllamaModel } from "./cortex-judgment-layer.js";
import { classifyGatewayRunResult, extractGatewayRunErrorMessage, type GatewayRunCompletedOutcome } from "./gateway-run-outcome.js";
import { emitResourceChanged } from "./resource-events.js";
import {
  GatewayLiveRuns,
  settleGatewayRun,
  type GatewayRunDeliverySink,
  type GatewayRunSource,
  type LiveGatewaySteerOutcome,
} from "./gateway-live-runs.js";

export type { GatewayRunCompletedOutcome } from "./gateway-run-outcome.js";

/**
 * The `buildCortexAgent` params for a gateway / saved-agent fire. `config` is the stored
 * config already normalised (`normalizeCortexAgentConfig`) and template-resolved; MCP ids
 * are resolved to configs by the caller. Pure, so the three build paths (runner, chat,
 * gateway) can be compared on one fixture (`build-path-parity.test.ts`).
 *
 * No `tracing` / `streaming`: a gateway fire is a one-shot `agent.run()` like a desk run,
 * so both keep the framework's tracer default; only chat sets them (see that test's allow-list).
 */
/**
 * Resolve the task prompt for a gateway/autonomic run.
 * Fallback chain: explicit prompt > task > autonomic manifest description > description > systemPrompt > generic instruction.
 */
export function resolveGatewayRunPrompt(config: Readonly<Record<string, unknown>>): string {
  const nonEmpty = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
  const manifest =
    config.autonomic && typeof config.autonomic === "object" && !Array.isArray(config.autonomic)
      ? (config.autonomic as Record<string, unknown>).manifest
      : undefined;
  const manifestDesc =
    manifest && typeof manifest === "object" && !Array.isArray(manifest)
      ? nonEmpty((manifest as Record<string, unknown>).description)
      : undefined;
  return (
    nonEmpty(config.prompt) ??
    nonEmpty(config.task) ??
    manifestDesc ??
    nonEmpty(config.description) ??
    nonEmpty(config.systemPrompt) ??
    "Execute your assigned task."
  );
}

export function gatewayConfigToBuildParams(input: {
  readonly agentId: string;
  readonly name: string;
  readonly config: Record<string, unknown>;
  readonly mcpConfigs: readonly MCPServerConfig[];
  /** Shared Tool Posture bundle resolved via `resolveToolPostureBundle(config, db, { headless: true })`. */
  readonly posture?: ToolPostureBundle;
  /** The posture-filtered `cortex` tool for an orchestrator / peer Bot's autonomous run (`gateway-fleet-tool.ts`). */
  readonly fleetTool?: GatewayFleetTool;
}): BuildCortexAgentParams {
  const { agentId, name, config } = input;
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
  const posNum = (v: unknown): number | undefined => (typeof v === "number" && v > 0 ? v : undefined);
  const obj = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

  const retryPolicyCfg = config.retryPolicy as { enabled?: boolean; maxRetries?: number; backoffMs?: number } | undefined;
  const maxRetries = retryPolicyCfg?.maxRetries;
  const retryPolicy = retryPolicyCfg?.enabled === true && typeof maxRetries === "number" && maxRetries > 0
    ? { enabled: true, maxRetries, backoffMs: typeof retryPolicyCfg.backoffMs === "number" ? retryPolicyCfg.backoffMs : 1000 }
    : undefined;
  const budget = config.budget as { tokenLimit?: number; costLimit?: number } | undefined;
  const grounding = config.grounding as { mode: "warn" | "block"; tolerance?: number } | undefined;
  const judgment = parseCortexJudgmentConfig(config.judgment);
  const modelRouting = obj(config.modelRouting)?.enabled
    ? (config.modelRouting as NonNullable<BuildCortexAgentParams["modelRouting"]>)
    : undefined;
  const durableRuns = effectiveDurableRuns(config);
  const effectivePosture = input.posture?.posture ?? resolveToolPosture(config);
  const postureActive = effectivePosture !== "explicit";
  // A resolved bundle's disclosure is final (Auto and Read-only leave it unset: the framework default
  // shows their small core from iteration 0); without a bundle an active posture falls back to "discover".
  const disclosure = input.posture ? input.posture.disclosure : postureActive ? "discover" : undefined;
  const toolPolicy = input.posture?.toolPolicy ?? buildToolPosturePolicy(effectivePosture);
  // Headless: nobody watches a gateway agent, so the default gate refuses instead of waiting.
  const approvalPolicy = input.posture
    ? input.posture.approvalPolicy
    : effectivePosture === "read-only"
      ? undefined
      : effectiveApprovalPolicy(config, { headless: true });
  const rawConfigBase = obj(config.rawConfig);
  // Headless: nobody watches a scheduled/gateway run to answer `request_user_input`,
  // so disable userInteraction unless the config explicitly opted in.
  const rawConfigWithInteraction: Record<string, unknown> =
    rawConfigBase?.userInteraction !== undefined
      ? rawConfigBase
      : { ...(rawConfigBase ?? {}), userInteraction: false };
  const rawToolsBase = obj(rawConfigWithInteraction.tools);
  const explicitDisclosure =
    typeof rawToolsBase?.disclosure === "string" && rawToolsBase.disclosure.trim().length > 0
      ? rawToolsBase.disclosure
      : undefined;
  const effectiveDisclosure = explicitDisclosure ?? disclosure;
  const effectiveFocusedTools =
    rawToolsBase?.focusedTools !== undefined ? rawToolsBase.focusedTools : input.posture?.focusedTools;
  const rawConfig: Record<string, unknown> =
    effectiveDisclosure || effectiveFocusedTools
      ? {
          ...rawConfigWithInteraction,
          tools: {
            ...(rawToolsBase ?? {}),
            ...(effectiveDisclosure ? { disclosure: effectiveDisclosure } : {}),
            ...(effectiveFocusedTools ? { focusedTools: effectiveFocusedTools } : {}),
          },
        }
      : rawConfigWithInteraction;
  const explicitTools = Array.isArray(config.tools) ? (config.tools as string[]) : undefined;
  const autonomicManifestAllow = (() => {
    const allow = obj(obj(obj(obj(config.autonomic)?.manifest)?.autonomy)?.tools)?.allow;
    if (!Array.isArray(allow)) return undefined;
    const concrete = allow.filter((t): t is string => typeof t === "string" && t.trim() !== "" && !t.includes("*"));
    return concrete.length > 0 ? concrete : undefined;
  })();
  const baseTools = postureActive && input.posture
    ? input.posture.mergedTools
    : explicitTools && explicitTools.length > 0
      ? explicitTools
      : autonomicManifestAllow ?? explicitTools;
  // An allowlist must name the fleet `cortex` tool, or the framework filters it out.
  const resolvedTools = input.fleetTool ? withCortexToolName(baseTools) : baseTools;
  const taskContext = coerceTaskContextRecord(config.taskContext);
  const skills = parseCortexSkillsConfig(config.skills);
  const documents = parseDocumentSpecs(config.documents);
  const terminalShellOptions = parseCortexShellOptions(config.terminalShellOptions);
  const outputSchema = obj(config.outputSchema);
  const harness = obj(config.harness);
  const model = str(config.model);
  const baseSystemPrompt = str(config.systemPrompt);
  const strategy = str(config.strategy);
  const tierProfile = readStoredTierProfile(config);
  const egress = readStoredEgress(config);
  const additionalToolNames = str(config.additionalToolNames);
  const shellAdditional = str(config.terminalShellAdditionalCommands);
  const shellAllowed = str(config.terminalShellAllowedCommands);
  const workspace = str(config.workspace) ?? str(obj(obj(config.autonomic)?.manifest)?.workspace);
  const additionalRoots = parseCortexAdditionalRoots(config.additionalRoots);
  const gateway = parseCortexGatewayConfig(config.gateway);
  const maxTokens = posNum(config.maxTokens);
  const numCtx = posNum(config.numCtx);
  const maxIterations = posNum(config.maxIterations);
  const minIterations = posNum(config.minIterations);
  const timeout = posNum(config.timeout);
  const dynamicSubAgents =
    input.posture?.posture === "read-only" ? undefined : resolveBotDynamicSubAgents(config);
  const delegationLines = buildBotDelegationSystemLines({
    role: str(config.role),
    dynamicSubAgents: dynamicSubAgents?.enabled === true,
    botId: agentId,
    hasWorkerTools: input.fleetTool !== undefined,
  });
  const promptLines = [...delegationLines, ...(input.fleetTool?.systemLines ?? [])];
  const systemPrompt =
    promptLines.length > 0
      ? [baseSystemPrompt, ...promptLines].filter(Boolean).join("\n\n")
      : baseSystemPrompt;

  return {
    agentName: name,
    agentId,
    provider: str(config.provider) ?? "anthropic",
    ...(model ? { model } : {}),
    ...(typeof config.temperature === "number" ? { temperature: config.temperature } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(numCtx !== undefined ? { numCtx } : {}),
    ...(typeof config.thinking === "boolean" ? { thinking: config.thinking } : {}),
    ...(strategy ? { strategy } : {}),
    ...(tierProfile ? { tierProfile } : {}),
    ...(egress ? { egress } : {}),
    ...(maxIterations !== undefined ? { maxIterations } : {}),
    ...(minIterations !== undefined ? { minIterations } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(taskContext ? { taskContext } : {}),
    healthCheck: config.healthCheck === true,
    ...(skills ? { skills } : {}),
    mcpConfigs: [...input.mcpConfigs],
    ...(resolvedTools !== undefined ? { tools: resolvedTools } : {}),
    ...(input.fleetTool ? { extraTools: [input.fleetTool.tool] } : {}),
    ...(additionalToolNames ? { additionalToolNames } : {}),
    ...(Array.isArray(config.agentTools) ? { agentTools: config.agentTools as CortexAgentToolEntry[] } : {}),
    ...(dynamicSubAgents ? { dynamicSubAgents } : {}),
    ...(obj(config.metaTools) ? { metaTools: config.metaTools as CortexMetaToolsConfig } : {}),
    ...(obj(config.observability) ? { observability: config.observability as CortexObservabilityConfig } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(retryPolicy ? { retryPolicy } : {}),
    ...(obj(config.fallbacks) ? { fallbacks: config.fallbacks as NonNullable<BuildCortexAgentParams["fallbacks"]> } : {}),
    ...(typeof config.verificationStep === "string" && config.verificationStep ? { verificationStep: config.verificationStep } : {}),
    ...(config.runtimeVerification === true ? { runtimeVerification: true as const } : {}),
    ...(config.terminalTools === true ? { terminalTools: true as const } : {}),
    ...(shellAdditional ? { terminalShellAdditionalCommands: shellAdditional } : {}),
    ...(shellAllowed ? { terminalShellAllowedCommands: shellAllowed } : {}),
    ...(typeof config.observabilityVerbosity === "string"
      ? { observabilityVerbosity: config.observabilityVerbosity as NonNullable<BuildCortexAgentParams["observabilityVerbosity"]> }
      : {}),
    strategySwitching: config.strategySwitching === true,
    ...(config.auditRationale === true ? { auditRationale: true as const } : {}),
    ...(obj(config.memory) ? { memory: config.memory as NonNullable<BuildCortexAgentParams["memory"]> } : {}),
    ...(typeof config.contextSynthesis === "string"
      ? { contextSynthesis: config.contextSynthesis as NonNullable<BuildCortexAgentParams["contextSynthesis"]> }
      : {}),
    ...(obj(config.guardrails) ? { guardrails: config.guardrails as NonNullable<BuildCortexAgentParams["guardrails"]> } : {}),
    ...(obj(config.persona) ? { persona: config.persona as NonNullable<BuildCortexAgentParams["persona"]> } : {}),
    ...(outputSchema ? { outputSchema } : {}),
    ...(config.outputSchemaOnParseFail === "degrade" || config.outputSchemaOnParseFail === "throw"
      ? { outputSchemaOnParseFail: config.outputSchemaOnParseFail }
      : {}),
    ...(budget && ((budget.tokenLimit ?? 0) > 0 || (budget.costLimit ?? 0) > 0) ? { budget } : {}),
    ...(grounding?.mode ? { grounding } : {}),
    ...(config.fabricationGuard === "off" || config.fabricationGuard === "warn" || config.fabricationGuard === "block"
      ? { fabricationGuard: config.fabricationGuard }
      : {}),
    ...(judgment ? { judgment } : {}),
    ...(harness ? { harness } : {}),
    ...(documents ? { documents } : {}),
    ...(modelRouting ? { modelRouting } : {}),
    ...(rawConfig && Object.keys(rawConfig).length > 0 ? { rawConfig } : {}),
    ...(durableRuns ? { durableRuns } : {}),
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(toolPolicy ? { toolPolicy } : {}),
    ...(workspace ? { workspace } : {}),
    ...(additionalRoots ? { additionalRoots } : {}),
    ...(terminalShellOptions ? { terminalShellOptions } : {}),
    // Read-only posture: the shell is the read-only preset, as in chat.
    ...(input.posture?.shellReadOnly ? { terminalShellReadOnly: true as const } : {}),
    ...(gateway ? { gateway } : {}),
  };
}

interface AgentProcess {
  readonly agentId: string;
  readonly name: string;
  cronExpression: string | null;
  running: boolean;            // true while a run is in progress
  lastFiredAt: number | null;
}

export class GatewayProcessManager {
  private processes = new Map<string, AgentProcess>();
  private readonly db: Database;
  private readonly ingestLayer: Layer.Layer<CortexIngestService>;

  // Effect-managed minute ticker backed by @reactive-agents/gateway ScheduleRegistry
  private masterScheduler: ManagedIntervalScheduler | null = null;
  private readonly scheduleRegistry: ScopedScheduleRegistry = createScopedScheduleRegistry();

  /** Long-lived agents that keep a gateway agent's messaging channels connected. */
  readonly channels: GatewayChannelHost;

  /** Called when an agent is saved, activated, paused or removed; the channel hub re-derives the rows migrated from it. */
  private agentHook: ((agentId: string) => Promise<void>) | null = null;

  /** The shared post-run handler for runs no caller supplied an `onRunCompleted` for (cron, heartbeat, manual Run now). */
  private runDelivery: GatewayRunDeliverySink | null = null;
  attachRunDelivery(sink: GatewayRunDeliverySink): void {
    this.runDelivery = sink;
  }

  /** Live gateway runs by run id (steer / stop reach them through here). */
  private readonly liveRuns = new GatewayLiveRuns();

  /** Whether `runId` is a gateway run that is executing in this process right now. */
  isRunLive(runId: string): boolean {
    return this.liveRuns.isLive(runId);
  }

  /** Inject guidance into a live gateway run (`agent.steer(runId, text)`); `live: false` when no such run is executing. */
  steerRun(runId: string, text: string): LiveGatewaySteerOutcome {
    return this.liveRuns.steer(runId, text);
  }

  /** Stop a live gateway run at its next step (`agent.stop`); `false` when no such run is executing. */
  stopRun(runId: string, reason = "Stopped from Cortex"): Promise<boolean> {
    return this.liveRuns.stop(runId, reason);
  }

  /**
   * Hand channel hosting to the hub: `owns` is the single-poller rule (a channel the hub hosts is never
   * also built by {@link GatewayChannelHost}); `onAgentChanged` keeps the hub's migrated rows in step with
   * the saved agent. Called once at server start, before {@link hydrate}.
   */
  attachChannelHub(hub: { owns: (channelId: string) => boolean; agentChanged: (agentId: string) => Promise<void> }): void {
    this.channels.setHubOwnership((id) => hub.owns(id));
    this.agentHook = (agentId) => hub.agentChanged(agentId);
  }

  /** Run-token source for a fired agent's shell (`run-shell-lease.ts`); set once at startup, after the ops API exists. */
  private shellCredentials: RunShellCredentials | undefined;
  attachRunShellCredentials(credentials: RunShellCredentials): void {
    this.shellCredentials = credentials;
  }

  /** Op deps for the fleet `cortex` tool an orchestrator / peer Bot's autonomous run gets; set once at startup. */
  private cortexOps: CortexOpDeps | undefined;
  attachCortexOps(deps: CortexOpDeps): void {
    this.cortexOps = deps;
  }

  /** The agent row was deleted (after the delete): the hub drops the channels and routes migrated from it. */
  agentRemoved(agentId: string): void {
    this.notifyHub(agentId);
  }

  private notifyHub(agentId: string): void {
    // The row update inside the hook is synchronous, so it lands before the legacy host's `sync` below.
    void this.agentHook?.(agentId).catch((e) => {
      cortexLog("warn", "gateway", "Channel hub could not follow an agent change", { agentId, ...formatErrorDetails(e) });
    });
  }

  constructor(db: Database, ingestLayer: Layer.Layer<CortexIngestService>) {
    this.db = db;
    this.ingestLayer = ingestLayer;
    this.channels = new GatewayChannelHost(db, ingestLayer, gatewayConfigToBuildParams);
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  /** Call once on server start — re-hydrates all active agents from DB. */
  async hydrate(): Promise<void> {
    const agents = getGatewayAgents(this.db);
    const active = agents.filter((a) => a.status === "active" && a.agent_type === "gateway");
    for (const a of active) {
      this.startProcess(a.agent_id, a.name, a.schedule, JSON.parse(a.config) as Record<string, unknown>);
    }
    if (active.length > 0) {
      cortexLog("info", "gateway", `Hydrated ${active.length} gateway agent(s)`);
    }
    this.ensureMasterTick();
  }

  /** Start or restart a gateway agent process. */
  startProcess(agentId: string, name: string, schedule: string | null, config: Record<string, unknown>): void {
    // Drop the existing tick entry; the channel host restarts itself in `sync` below.
    this.dropProcess(agentId);
    // First: the hub claims this agent's channels (a newly added one included) before the legacy host looks.
    this.notifyHub(agentId);

    const proc: AgentProcess = {
      agentId,
      name,
      cronExpression: schedule,
      running: false,
      lastFiredAt: null,
    };
    this.processes.set(agentId, proc);

    if (schedule) {
      void Effect.runPromise(
        this.scheduleRegistry.registry
          .create({
            id: agentId,
            name,
            cron: schedule,
            instruction: name,
            agentId,
            catchUp: { mode: "skip" },
            source: "config",
          })
          .pipe(Effect.ignore),
      );
    }

    // Messaging channels run in their own long-lived agent; failures show in the gateway
    // overview (`channels.status`), never here.
    void this.channels.sync(agentId, name, config).catch((e) => {
      cortexLog("warn", "gateway", `Channel host failed for "${name}"`, { agentId, ...formatErrorDetails(e) });
    });

    cortexLog("info", "gateway", `Started process for "${name}"`, {
      agentId,
      schedule: schedule ?? "manual",
    });

    this.ensureMasterTick();
  }

  /** Stop and remove a gateway agent process. */
  stopProcess(agentId: string): void {
    this.notifyHub(agentId);
    void this.channels.stop(agentId);
    this.dropProcess(agentId);
  }

  private dropProcess(agentId: string): void {
    const proc = this.processes.get(agentId);
    if (!proc) return;
    this.processes.delete(agentId);
    void Effect.runPromise(
      this.scheduleRegistry.registry.remove(agentId).pipe(Effect.ignore),
    );
    cortexLog("info", "gateway", `Stopped process for "${proc.name}"`, { agentId });
  }

  /** Immediately trigger a gateway agent run with an explicit prompt override and optional Reflex execution metadata. */
  async fireTrigger(
    agentId: string,
    promptOverride: string,
    variableValues: Record<string, string | number> = {},
    reflexOptions?: {
      readonly runContext?: string | undefined;
      readonly modelOverride?: { readonly provider?: string | undefined; readonly model?: string | undefined } | null | undefined;
      readonly effortOverride?: string | undefined;
      readonly workspaceOverride?: string | undefined;
      readonly delivery?: { readonly target: string; readonly letAutonomicReact: boolean } | undefined;
      readonly onRunCompleted?: ((outcome: GatewayRunCompletedOutcome) => void | Promise<void>) | undefined;
    },
  ): Promise<{ runId: string; agentId: string } | { error: string }> {
    const row = getGatewayAgent(this.db, agentId);
    if (!row) return { error: `Agent ${agentId} not found in DB` };
    if (row.status !== "active") {
      return { error: `Agent "${row.name}" is paused (status: ${row.status})` };
    }
    const baseConfig = JSON.parse(row.config) as Record<string, unknown>;
    const config: Record<string, unknown> = {
      ...baseConfig,
      ...(promptOverride.trim() !== "" ? { prompt: promptOverride } : {}),
      ...(reflexOptions?.modelOverride?.provider ? { provider: reflexOptions.modelOverride.provider } : {}),
      ...(reflexOptions?.modelOverride?.model ? { model: reflexOptions.modelOverride.model } : {}),
      ...(reflexOptions?.effortOverride ? { effort: reflexOptions.effortOverride } : {}),
      ...(reflexOptions?.workspaceOverride?.trim() ? { workspace: reflexOptions.workspaceOverride.trim() } : {}),
      ...(reflexOptions?.runContext ? { reflexRunContext: reflexOptions.runContext } : {}),
      ...(reflexOptions?.delivery ? { reflexDelivery: reflexOptions.delivery } : {}),
    };
    try {
      const result = await this.fireAgent(
        agentId,
        row.name,
        config,
        variableValues,
        reflexOptions?.onRunCompleted,
        "reflex",
      );
      if (!result) return { error: `Failed to start agent "${row.name}" — check server logs` };
      return result;
    } catch (e) {
      return { error: String(e) };
    }
  }

  /** Immediately trigger a gateway agent run (ignores schedule). */
  async triggerNow(
    agentId: string,
    variableValues: Record<string, string | number> = {},
  ): Promise<{ runId: string; agentId: string } | { error: string }> {
    const row = getGatewayAgent(this.db, agentId);
    if (!row) return { error: `Agent ${agentId} not found in DB` };

    // Gateway agents maintain a managed process. Ad-hoc agents are fire-on-demand only.
    if (row.agent_type === "gateway" && !this.processes.has(agentId)) {
      this.startProcess(agentId, row.name, row.schedule, JSON.parse(row.config) as Record<string, unknown>);
    }

    const config = JSON.parse(row.config) as Record<string, unknown>;
    try {
      const result = await this.fireAgent(agentId, row.name, config, variableValues, undefined, "manual");
      if (!result) return { error: `Failed to start agent "${row.name}" — check server logs` };
      return result;
    } catch (e) {
      return { error: String(e) };
    }
  }

  /** List currently registered processes with their state. */
  listProcesses() {
    return [...this.processes.values()].map((p) => ({
      agentId:       p.agentId,
      name:          p.name,
      schedule:      p.cronExpression,
      running:       p.running,
      lastFiredAt:   p.lastFiredAt,
    }));
  }

  // ── Internal ───────────────────────────────────────────────────────────

  private ensureMasterTick() {
    if (this.masterScheduler?.isRunning) return;
    // Align first tick to the next whole minute, then every minute after.
    // ManagedIntervalScheduler cancels both the initial delay and recurring ticks on destroy().
    const msUntilNextMinute = (60 - new Date().getSeconds()) * 1000 - new Date().getMilliseconds();
    this.masterScheduler = new ManagedIntervalScheduler({
      name: "gateway-master-tick",
      initialDelayMs: msUntilNextMinute,
      intervalMs: 60_000,
      onTick: () => this.tick(),
      onError: (err) => {
        cortexLog("warn", "gateway", "Master tick failed", formatErrorDetails(err));
      },
    });
    this.masterScheduler.start();

    cortexLog("info", "gateway", `Master tick starts in ${Math.round(msUntilNextMinute / 1000)}s`);
  }

  private async tick(): Promise<void> {
    const now = new Date();
    const fires = await Effect.runPromise(
      this.scheduleRegistry.registry.collectDue(now.getTime()).pipe(
        Effect.catchAll(() => Effect.succeed([] as const)),
      ),
    );
    for (const fire of fires) {
      const agentId = fire.scheduleId;
      const proc = this.processes.get(agentId);
      if (!proc || !proc.cronExpression) continue;
      if (proc.running) continue; // skip if already running

      cortexLog("info", "gateway", `Cron fired for "${proc.name}"`, {
        agentId,
        expression: proc.cronExpression,
        time: now.toISOString(),
      });

      const row = getGatewayAgent(this.db, agentId);
      if (!row || row.status !== "active") continue;

      const config = JSON.parse(row.config) as Record<string, unknown>;
      void this.fireAgent(agentId, proc.name, config).then(() => {
        proc.lastFiredAt = Date.now();
      });
    }
  }

  private async fireAgent(
    agentId: string,
    name: string,
    configRaw: Record<string, unknown>,
    variableValues: Record<string, string | number> = {},
    onRunCompleted?: (outcome: GatewayRunCompletedOutcome) => void | Promise<void>,
    source: GatewayRunSource = "cron",
  ): Promise<{ runId: string; agentId: string } | null> {
    const proc = this.processes.get(agentId);
    if (proc) { proc.running = true; emitResourceChanged("autonomics", "update", agentId); }

    let config = normalizeCortexAgentConfig(configRaw);
    const runId = generateTaskId();

    // Resolve `{{tokens}}` before reading `prompt`/building the agent. Manual
    // "trigger now" runs supply `variableValues` (from the fill-modal); scheduled
    // cron runs pass none, so each token falls back to its variable's DEFAULT. A
    // required variable with neither a value nor a default stays unresolved → fail
    // this run with a clear message recorded to cortex_runs.error_message; do NOT
    // build with literal tokens.
    const _configVars = (config as { variables?: VariableDef[] }).variables;
    const _vars = Array.isArray(_configVars) ? _configVars : [];
    // Layered like a desk run: supplied > the agent's own defaults > global variables > built-ins.
    // `{{secret.*}}` is never resolved here (the resolved config is snapshotted); see the MCP funnel.
    const _resolved = resolveTemplate(
      config,
      _vars,
      variableValues,
      runtimeScopes({ agentName: name, workspace: typeof config.workspace === "string" ? config.workspace : undefined }),
    );
    if (_resolved.unresolved.length > 0) {
      const msg = unresolvedMessage(_resolved.unresolved);
      if (proc) proc.running = false;
      // Record the failure the codebase-canonical way (same call ingest-service uses).
      // The run row does not exist yet at this pre-build stage, so create it first.
      try {
        upsertRun(this.db, agentId, runId);
        updateRunStats(this.db, runId, {
          status: "failed",
          completedAt: Date.now(),
          errorMessage: msg,
        });
      } catch { /* ok */ }
      throw new Error(msg);
    }
    config = _resolved.value;

    // `prompt` is the task instruction; `systemPrompt` is the separate system context.
    // Fallback chain: explicit prompt > task > manifest description > description > systemPrompt > generic instruction.
    const prompt = resolveGatewayRunPrompt(config);

    let shellLease: ShellLease | undefined;
    try {
      const ingest = await Effect.runPromise(
        CortexIngestService.pipe(Effect.provide(this.ingestLayer)),
      );

      const mcpIds = (config.mcpServerIds as string[] | undefined)?.filter((x) => typeof x === "string" && x.length > 0) ?? [];
      const mcpConfigs = getEnabledMcpConfigsByIds(this.db, mcpIds);
      const posture = resolveToolPostureBundle(config, this.db, { headless: true });

      cortexLog("debug", "gateway", "prepared normalized agent config for run", {
        agentId,
        runId,
        config,
      });

      // An orchestrator / peer Bot's autonomous run gets the posture-filtered `cortex` tool (fleet ops), like its Home Chat.
      const fleetTool = buildGatewayFleetTool(this.cortexOps, agentId, config, posture.posture);
      // A cron fire is a one-shot `agent.run()`: it never starts the gateway loop, so it builds
      // without the gateway block (access control and queue belong to the channel host's agent).
      const { gateway: _gatewayLoopOnly, ...buildParams } = gatewayConfigToBuildParams({
        agentId,
        name,
        config,
        mcpConfigs: posture.posture === "explicit" ? mcpConfigs : posture.mcpConfigs,
        posture,
        ...(fleetTool ? { fleetTool } : {}),
      });
      // The run's shell token: minted now, revoked when the run ends (the `.finally` below) or fails to start (the `catch`).
      shellLease = shellLeaseForBuild(this.shellCredentials, buildParams, { runKey: runId, posture: posture.posture, botId: agentId });
      shellLease?.begin();
      // Settings' verify command (exit gate) applies when the agent sets none of its own.
      const harness = withSettingsVerifyCommand(this.db, buildParams.harness);
      const fastOllamaModel = settingsFastOllamaModel(this.db);
      const agent = await buildCortexAgent({
        ...buildParams,
        processOwner: { botId: agentId, runId },
        ...(harness ? { harness } : {}),
        ...(fastOllamaModel !== undefined ? { fastOllamaModel } : {}),
        ...(shellLease ? { terminalShellEnv: shellLease.env } : {}),
      });
      const agentId_ = agent.agentId;

      // Pre-create the run row so the UI can find it immediately on navigation.
      // Without this, a GET /api/runs/:runId races the first ingest event and returns 404,
      // causing run-store to give up and show the run as "failed".
      // Snapshot the resolved config so this run can be Rerun / Edit & Rerun from the run
      // detail page like any desk run. `variables` is dropped: tokens are already resolved.
      const { variables: _resolvedVariables, ...resolvedConfig } = config as Record<string, unknown>;
      upsertRun(this.db, agentId_, runId, null, JSON.stringify({ ...resolvedConfig, prompt }));

      const unsubscribe = await agent.subscribe((event) => {
        Effect.runFork(
          ingest.handleEvent(agentId_, runId, { v: 1, agentId: agentId_, runId, event })
            .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "cortex/server/services/gateway-process-manager.ts:301", tag: errorTag(err) }))),
        );
      });

      cortexLog("info", "gateway", `Running "${name}"`, { agentId, runId });

      // Durable HITL: retain a paused agent (approval or question) so approve/deny and
      // respondToInteraction work from the shared Cortex endpoints (same as runner).
      let paused = false;
      let counted = false;
      const recordRunCount = () => {
        if (counted) return;
        counted = true;
        try { this.db.prepare("UPDATE cortex_agents SET run_count = run_count + 1, last_run_at = ? WHERE agent_id = ?").run(Date.now(), agentId); } catch { /* ok */ }
      };
      let costSettled: Promise<void> = Promise.resolve();
      const unwatchLive = durableApprovals.watchLiveWaits(buildParams, { agentId: agentId_, agent });
      const startedAt = Date.now();
      this.liveRuns.add(runId, agent);
      const onDispose = () => { this.liveRuns.remove(runId); try { unsubscribe(); } catch { /* ok */ } };
      // One settle path: the caller's own callback (Reflex runs it through the shared handler), else the shared handler itself.
      const settle = (outcome: GatewayRunCompletedOutcome): void =>
        settleGatewayRun(onRunCompleted, this.runDelivery, { agentName: name, source }, outcome);
      const onResult = (res: unknown) => {
        storeRunReceipt(ingest, { agentId: agentId_, runId }, res);
        const r = res as { object?: unknown; objectError?: string };
        if (r.object !== undefined || r.objectError !== undefined) {
          Effect.runFork(
            ingest.handleEvent(agentId_, runId, {
              v: 1, agentId: agentId_, runId,
              event: structuredOutputExtractedEvent(runId, agentId_, { object: r.object, objectError: r.objectError }),
            }).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "cortex/server/services/gateway-process-manager.ts:structured-output", tag: errorTag(err) }))),
          );
        }
        // Classify truthfully: a max_iterations / success:false result is `failed`, never `completed`.
        // A paused result is not finished: delivery waits until it is resolved and ends.
        const verdict = classifyGatewayRunResult(res);
        if (verdict.status !== "paused") {
          settle({
            runId, agentId: agentId_, status: verdict.status,
            ...(verdict.output !== undefined ? { output: verdict.output } : {}),
            ...(verdict.error !== undefined ? { error: verdict.error } : {}),
            ...(verdict.terminatedBy !== undefined ? { terminatedBy: verdict.terminatedBy } : {}),
            ...(verdict.tokensUsed !== undefined ? { tokensUsed: verdict.tokensUsed } : {}),
            durationMs: Date.now() - startedAt,
          });
        }
        recordRunCount();
      };

      void agent.run(prompt, { taskId: runId, origin: "gateway", ...toolPostureRunOption(posture.posture) })
        .then((result) => {
          costSettled = runCostSettled(result);
          if (durableApprovals.keepIfPaused({ agentId: agentId_, cortexRunId: runId, agent, startedAt, onResult, onDispose }, result) !== undefined) {
            paused = true;
            return;
          }
          onResult(result);
        })
        .catch((err) => {
          cortexLog("warn", "gateway", `Agent "${name}" run failed`, { agentId, runId, ...formatErrorDetails(err) });
          settle({
            runId, agentId: agentId_, status: "failed",
            error: extractGatewayRunErrorMessage(err), durationMs: Date.now() - startedAt,
          });
        })
        .finally(() => {
          shellLease?.end();
          unwatchLive();
          if (proc) { proc.running = false; emitResourceChanged("autonomics", "update", agentId); }
          // Paused (awaiting-approval / awaiting-interaction) runs keep agent + subscription until resolved.
          if (paused) { this.liveRuns.remove(runId); return; }
          void costSettled.then(() => { onDispose(); return agent.dispose(); }).catch((err) => {
            cortexLog("warn", "gateway", `agent.dispose() failed for "${name}"`, { agentId, runId, ...formatErrorDetails(err) });
          });
          recordRunCount();
        });

      return { runId, agentId: agentId_ };
    } catch (e) {
      shellLease?.end();
      const msg = String(e);
      cortexLog("warn", "gateway", `Failed to start agent "${name}": ${msg}`, {
        agentId,
        ...formatErrorDetails(e),
      });
      if (proc) proc.running = false;
      // Re-throw so triggerNow can return a proper error
      throw new Error(msg);
    }
  }

  destroy() {
    this.agentHook = null; // shutdown is not an agent change
    this.masterScheduler?.stop();
    this.masterScheduler = null;
    for (const [id] of this.processes) this.stopProcess(id);
    void this.scheduleRegistry.close();
    void this.channels.destroy();
  }
}
