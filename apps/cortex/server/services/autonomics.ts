/**
 * Autonomics CRUD & live projection service.
 *
 * Reuses:
 * - `@reactive-agents/runtime` `BOT_HOME_SCHEMA_VERSION` / `compileBotHomePolicy`
 *   to validate every `BotHomeManifest` against the single runtime policy compiler.
 * - `@reactive-agents/gateway` `parseCron` to validate schedule expressions.
 * - Existing `cortex_agents` SQLite table via `db/queries.ts` (zero duplicate DBs).
 * - Existing `projectBotInbox` (`services/bot-inbox.ts`) to merge live `runs.db`
 *   `WorkItem`, `DecisionGate`, `DurableWait`, and `StimulusEvaluated` summaries.
 */
import { Effect, Either } from "effect";
import {
  BOT_HOME_SCHEMA_VERSION,
  compileBotHomePolicy,
  type BotHomeAutonomy,
  type BotHomeManifest,
  type CompiledBotHomePolicy,
  type NetworkEgressPolicyOptions,
} from "@reactive-agents/runtime";
import type { ModelTier } from "@reactive-agents/reasoning";
import {
  createGatewayAgent,
  deleteGatewayAgent,
  getGatewayAgent,
  getGatewayAgents,
  updateGatewayAgent,
  type GatewayAgentRow,
} from "../db/queries.js";
import { runTotalsByAgent, shownRunTotals, type AgentRunTotals } from "../db/agent-run-totals.js";
import { projectBotInbox, type BotInboxOptions, type BotInboxProjection } from "./bot-inbox.js";
import {
  buildAutonomicRunSummaryMap,
  EMPTY_AUTONOMIC_SUMMARY,
  type AutonomicRunSummary,
} from "./autonomics-summary.js";
export type { AutonomicRunSummary } from "./autonomics-summary.js";
import { savedRunDefaults } from "./run-defaults.js";
import {
  autonomicAutonomyForPosture,
  parseToolPosture,
  postureFromAutonomicPolicy,
  type ToolPosture,
} from "./tool-posture.js";
import {
  asOptionalString,
  DEFAULT_AUTONOMIC_MAX_ITERATIONS,
  inferProviderForModel,
  isRecord,
  readStoredBudget,
  readStoredDynamicSubAgents,
  readStoredMaxIterations, readStoredMcpServerIds, readStoredMemory, readStoredNotifications,
  resolveProviderForModel, VALID_TRIGGER_MODES, validateAutonomicId, validateAutonomicTrigger,
  validateBotRole, validateBudget, validateDynamicSubAgents, validateMaxIterations, validateMcpServerIds, validateMemoryConfig, validateNotifications,
  type AutonomicBudgetConfig, type AutonomicMemoryConfig, type AutonomicNotificationsConfig,
  type AutonomicTriggerConfig, type AutonomicTriggerMode, type AutonomicValidationError,
} from "./autonomics-config.js";
import {
  readStoredEgress,
  readStoredStrategy,
  readStoredTierProfile,
  validateAutonomicEgress,
  validateAutonomicStrategy,
  validateAutonomicTierProfile,
  type AutonomicStrategy,
} from "./autonomics-policy.js";
import { ensureBotHomeSession, syncBotHomeSessionConfig } from "./bot-home-chat.js";
import { readStoredBotRole, readStoredBotTeam, type BotRole, type BotTeamConfig } from "./fleet-team.js";
import { listAllBotWorkersByParent, listBotWorkers, type BotWorkerRecord } from "./bot-workers.js";
import { listInstalledWorkerWaitsByParent, type ActiveWorkerWait } from "./bot-worker-wakeup.js";
export {
  DEFAULT_AUTONOMIC_MAX_ITERATIONS,
  inferProviderForModel,
  validateAutonomicId,
  validateAutonomicTrigger,
  type AutonomicBudgetConfig,
  type AutonomicNotificationsConfig,
  type AutonomicTriggerConfig,
  type AutonomicTriggerMode,
} from "./autonomics-config.js";

/** SQLite database handle matching the existing `db/queries.ts` functions (avoids adding new `bun:sqlite` imports). */
export type AutonomicsDb = Parameters<typeof getGatewayAgents>[0];

/** Compact summary of the compiled `BotHome` tool policy for UI cards. */
export interface AutonomicPolicySummary {
  readonly defaultAction: "allow" | "deny";
  readonly toolRuleCount: number;
  readonly allowedTools: readonly string[];
  readonly deniedTools: readonly string[];
  readonly requireApprovalTools: readonly string[];
  readonly wakeMode?: "event-driven" | "scheduled" | "hybrid";
}

/** Live `runs.db` rollup merged onto an Autonomic entry (re-exported from `autonomics-summary.ts`). */

/** Unified Autonomic record returned by `/api/autonomics`. */
export interface AutonomicEntry {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly configured: boolean;
  readonly status: "active" | "paused" | "external";
  readonly manifest: BotHomeManifest | null;
  readonly policySummary: AutonomicPolicySummary | null;
  /** Resolved 3-mode Tool Posture (`auto` | `read-only` | `explicit`). */
  readonly toolPosture: ToolPosture;
  readonly provider: string | null;
  readonly model: string | null;
  readonly strategy: AutonomicStrategy | null;
  readonly tierProfile: ModelTier | null;
  readonly egress: NetworkEgressPolicyOptions | null;
  readonly maxIterations: number;
  readonly askBeforeRiskyTools: boolean;
  readonly dynamicSubAgents: boolean;
  readonly budget: AutonomicBudgetConfig | null;
  readonly memory?: AutonomicMemoryConfig;
  readonly notifications: AutonomicNotificationsConfig;
  readonly mcpServerIds: readonly string[];
  readonly systemPrompt: string | null;
  readonly soul: string | null;
  readonly prompt: string | null;
  readonly trigger: AutonomicTriggerConfig | null;
  readonly schedule: string | null;
  readonly homeSessionId: string | null;
  readonly role: BotRole;
  readonly teamConfig: BotTeamConfig | null;
  readonly workers: readonly BotWorkerRecord[];
  readonly activeWorkerWaits?: readonly ActiveWorkerWait[];
  readonly processRunning: boolean;
  readonly lastFiredAt: number | null;
  readonly lastRunAt: number | null;
  readonly runCount: number;
  readonly createdAt: number | null;
  readonly updatedAt: number | null;
  readonly summary: AutonomicRunSummary;
}

/** Minimal gateway lifecycle contract needed by `/api/autonomics`. */
export interface AutonomicsGateway {
  listProcesses(): ReadonlyArray<{
    readonly agentId: string;
    readonly running: boolean;
    readonly lastFiredAt: number | null;
  }>;
  startProcess(
    agentId: string,
    name: string,
    schedule: string | null,
    config: Record<string, unknown>,
  ): void;
  stopProcess(agentId: string): void;
  agentRemoved(agentId: string): void;
  triggerNow(
    agentId: string,
    variableValues?: Record<string, string | number>,
  ): Promise<{ runId: string; agentId: string } | { error: string }>;
}

/** Stored payload under `cortex_agents.config.autonomic`. */
interface StoredAutonomicBlock {
  readonly manifest: BotHomeManifest;
  readonly trigger: AutonomicTriggerConfig;
}

/** Validation error returned by create/update operations. */
export type AutonomicMutationError = AutonomicValidationError;

/** Successful mutation result carrying the updated `AutonomicEntry`. */
export type AutonomicMutationResult =
  | { readonly ok: true; readonly entry: AutonomicEntry }
  | AutonomicMutationError;

/** Input accepted by {@link createAutonomic}. */
export interface CreateAutonomicInput {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly description?: unknown;
  readonly soul?: unknown;
  readonly systemPrompt?: unknown;
  readonly prompt?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly strategy?: unknown;
  readonly tierProfile?: unknown;
  readonly egress?: unknown;
  readonly maxIterations?: unknown;
  readonly askBeforeRiskyTools?: unknown;
  readonly dynamicSubAgents?: unknown;
  readonly role?: unknown;
  readonly budget?: unknown;
  readonly memory?: unknown;
  readonly notifications?: unknown;
  readonly mcpServerIds?: unknown;
  readonly enabled?: unknown;
  readonly toolPosture?: unknown;
  readonly autonomy?: unknown;
  readonly manifest?: unknown;
  readonly trigger?: unknown;
}

/** Input accepted by {@link updateAutonomic}. */
export interface UpdateAutonomicInput {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly soul?: unknown;
  readonly systemPrompt?: unknown;
  readonly prompt?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly strategy?: unknown;
  readonly tierProfile?: unknown;
  readonly egress?: unknown;
  readonly maxIterations?: unknown;
  readonly askBeforeRiskyTools?: unknown;
  readonly dynamicSubAgents?: unknown;
  readonly role?: unknown;
  readonly budget?: unknown;
  readonly memory?: unknown;
  readonly notifications?: unknown;
  readonly mcpServerIds?: unknown;
  readonly enabled?: unknown;
  readonly status?: unknown;
  readonly toolPosture?: unknown;
  readonly autonomy?: unknown;
  readonly manifest?: unknown;
  readonly trigger?: unknown;
}

function summarizePolicy(compiled: CompiledBotHomePolicy): AutonomicPolicySummary {
  const rules = compiled.policy.tools.rules ?? {};
  const allowedTools: string[] = [];
  const deniedTools: string[] = [];
  const requireApprovalTools: string[] = [];
  for (const [pattern, rule] of Object.entries(rules)) {
    if (rule.action === "allow") allowedTools.push(pattern);
    else if (rule.action === "deny") deniedTools.push(pattern);
    else if (rule.action === "require-approval") requireApprovalTools.push(pattern);
  }
  return {
    defaultAction: compiled.policy.tools.defaultAction ?? "deny",
    toolRuleCount: Object.keys(rules).length,
    allowedTools,
    deniedTools,
    requireApprovalTools,
    ...(compiled.wake ? { wakeMode: compiled.wake.mode } : {}),
  };
}

function parseAgentConfig(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function extractAutonomicBlock(config: Record<string, unknown>): StoredAutonomicBlock | null {
  const raw = config.autonomic;
  if (!isRecord(raw) || !isRecord(raw.manifest)) return null;
  const triggerRaw = isRecord(raw.trigger) ? raw.trigger : { mode: "manual" };
  const mode = typeof triggerRaw.mode === "string" && VALID_TRIGGER_MODES.has(triggerRaw.mode)
    ? (triggerRaw.mode as AutonomicTriggerMode)
    : "manual";
  const schedule = asOptionalString(triggerRaw.schedule);
  const event = asOptionalString(triggerRaw.event);
  const ruleId = asOptionalString(triggerRaw.ruleId);
  return {
    manifest: raw.manifest as BotHomeManifest,
    trigger: {
      mode,
      ...(schedule !== undefined ? { schedule } : {}),
      ...(event !== undefined ? { event } : {}),
      ...(ruleId !== undefined ? { ruleId } : {}),
      ...(typeof triggerRaw.dedupeTtlMs === "number" ? { dedupeTtlMs: triggerRaw.dedupeTtlMs } : {}),
      ...(typeof triggerRaw.debounceMs === "number" ? { debounceMs: triggerRaw.debounceMs } : {}),
    },
  };
}

function buildCandidateManifest(
  id: string,
  name: string,
  description: string | undefined,
  provider: string,
  model: string | undefined,
  autonomyRaw: unknown,
  explicitManifest: unknown,
  trigger: AutonomicTriggerConfig,
): unknown {
  if (isRecord(explicitManifest)) {
    return {
      schemaVersion: BOT_HOME_SCHEMA_VERSION,
      ...explicitManifest,
      id,
      name: asOptionalString(explicitManifest.name) ?? name,
      ...(description !== undefined ? { description } : {}),
    };
  }
  const baseAutonomy: BotHomeAutonomy = isRecord(autonomyRaw)
    ? (autonomyRaw as BotHomeAutonomy)
    : { defaultAction: "deny" };
  const wakeMode: "event-driven" | "scheduled" = trigger.mode === "schedule" ? "scheduled" : "event-driven";
  const autonomy: BotHomeAutonomy =
    baseAutonomy.wake !== undefined ? baseAutonomy : { ...baseAutonomy, wake: { enabled: true, mode: wakeMode } };

  return {
    schemaVersion: BOT_HOME_SCHEMA_VERSION,
    id,
    name,
    ...(description !== undefined ? { description } : {}),
    autonomy,
    ...(model !== undefined ? { models: { workModel: { provider, model } } } : {}),
  };
}

function compileManifestOrError(
  candidate: unknown,
): Effect.Effect<{ ok: true; compiled: CompiledBotHomePolicy } | AutonomicMutationError, never> {
  return Effect.either(compileBotHomePolicy(candidate)).pipe(
    Effect.map((res) =>
      Either.isLeft(res)
        ? { ok: false as const, status: 400 as const, code: res.left.reason, error: res.left.message }
        : { ok: true as const, compiled: res.right },
    ),
  );
}

async function rowToAutonomicEntry(
  row: GatewayAgentRow,
  totals: AgentRunTotals | undefined,
  proc: { running: boolean; lastFiredAt: number | null } | undefined,
  summary: AutonomicRunSummary,
  workers: readonly BotWorkerRecord[] = [],
): Promise<AutonomicEntry | null> {
  const config = parseAgentConfig(row.config);
  const block = extractAutonomicBlock(config);
  if (!block) return null;

  const compiledRes = await Effect.runPromise(compileManifestOrError(block.manifest));
  const policySummary = compiledRes.ok ? summarizePolicy(compiledRes.compiled) : null;
  const toolPosture = parseToolPosture(config.toolPosture) ?? postureFromAutonomicPolicy(policySummary);
  const shown = shownRunTotals(row, totals);
  const description = asOptionalString(block.manifest.description);
  const effectiveTrigger: AutonomicTriggerConfig =
    block.trigger.mode === "manual" && row.schedule?.trim()
      ? { mode: "schedule", schedule: row.schedule.trim() }
      : block.trigger;

  return {
    id: row.agent_id,
    name: row.name,
    ...(description !== undefined ? { description } : {}),
    configured: true,
    status: row.status === "paused" ? "paused" : "active",
    manifest: block.manifest,
    policySummary,
    toolPosture,
    provider: asOptionalString(config.provider) ?? null,
    model: asOptionalString(config.model) ?? null,
    strategy: readStoredStrategy(config),
    tierProfile: readStoredTierProfile(config),
    egress: readStoredEgress(config),
    maxIterations: readStoredMaxIterations(config),
    askBeforeRiskyTools: config.askBeforeRiskyTools !== false,
    dynamicSubAgents: readStoredDynamicSubAgents(config, row.agent_id),
    budget: readStoredBudget(config),
    memory: readStoredMemory(config),
    notifications: readStoredNotifications(config),
    mcpServerIds: readStoredMcpServerIds(config),
    systemPrompt: asOptionalString(config.systemPrompt) ?? null,
    soul: asOptionalString(config.systemPrompt) ?? null,
    prompt: asOptionalString(config.prompt) ?? null,
    trigger: effectiveTrigger,
    schedule: row.schedule,
    homeSessionId: row.home_session_id ?? null,
    role: readStoredBotRole(config, row.agent_id),
    teamConfig: readStoredBotTeam(config),
    workers,
    activeWorkerWaits: listInstalledWorkerWaitsByParent().get(row.agent_id) ?? [],
    processRunning: proc?.running ?? false,
    lastFiredAt: proc?.lastFiredAt ?? null,
    lastRunAt: shown.lastRunAt,
    runCount: shown.runCount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    summary,
  };
}

/**
 * List all configured `BotHome` / Autonomic manifests in `cortex_agents`,
 * merged with live `runs.db` summaries (including external CLI/runtime agents
 * that have `runs.db` entries without a Cortex manifest).
 */
export async function listAutonomics(
  db: AutonomicsDb,
  gateway: AutonomicsGateway,
  inboxOpts: BotInboxOptions = {},
): Promise<{ readonly autonomics: readonly AutonomicEntry[]; readonly warnings: BotInboxProjection["warnings"] }> {
  const projection = await Effect.runPromise(projectBotInbox({ db, ...inboxOpts }));
  const summaryMap = buildAutonomicRunSummaryMap(projection);
  const totalsMap = runTotalsByAgent(db);
  const procsMap = new Map(gateway.listProcesses().map((p) => [p.agentId, p]));
  const workersByParent = listAllBotWorkersByParent(db);

  const entries: AutonomicEntry[] = [];
  const seenIds = new Set<string>();

  for (const row of getGatewayAgents(db)) {
    const summary = summaryMap.get(row.agent_id) ?? EMPTY_AUTONOMIC_SUMMARY;
    const entry = await rowToAutonomicEntry(row, totalsMap.get(row.agent_id), procsMap.get(row.agent_id), summary, workersByParent.get(row.agent_id) ?? []);
    if (!entry) continue;
    seenIds.add(entry.id);
    entries.push(entry);
  }

  for (const [agentId, summary] of summaryMap.entries()) {
    if (seenIds.has(agentId)) continue;
    entries.push({
      id: agentId,
      name: agentId,
      configured: false,
      status: "external",
      manifest: null,
      policySummary: null,
      toolPosture: "explicit",
      provider: null,
      model: null,
      strategy: null,
      tierProfile: null,
      egress: null,
      maxIterations: DEFAULT_AUTONOMIC_MAX_ITERATIONS,
      askBeforeRiskyTools: true,
      dynamicSubAgents: false,
      budget: null,
      notifications: { muted: false },
      mcpServerIds: [],
      systemPrompt: null,
      soul: null,
      prompt: null,
      trigger: null,
      schedule: null,
      homeSessionId: null,
      role: "specialist",
      teamConfig: null,
      workers: [],
      processRunning: false,
      lastFiredAt: null,
      lastRunAt: summary.lastUpdatedAt,
      runCount: 0,
      createdAt: null,
      updatedAt: summary.lastUpdatedAt,
      summary,
    });
  }

  entries.sort((a, b) => {
    const aAttn = a.summary.pendingGateCount + a.summary.needsYouCount;
    const bAttn = b.summary.pendingGateCount + b.summary.needsYouCount;
    if (bAttn !== aAttn) return bAttn - aAttn;
    if (a.configured !== b.configured) return a.configured ? -1 : 1;
    const aTs = a.updatedAt ?? a.summary.lastUpdatedAt ?? 0;
    const bTs = b.updatedAt ?? b.summary.lastUpdatedAt ?? 0;
    if (bTs !== aTs) return bTs - aTs;
    return a.id.localeCompare(b.id);
  });

  return { autonomics: entries, warnings: projection.warnings };
}

/** Validate and persist a new Autonomic (`BotHomeManifest`) in `cortex_agents`. */
export async function createAutonomic(
  db: AutonomicsDb,
  gateway: AutonomicsGateway,
  input: CreateAutonomicInput,
): Promise<AutonomicMutationResult> {
  const idRes = validateAutonomicId(input.id);
  if (!idRes.ok) return idRes;
  const id = idRes.id;

  if (getGatewayAgent(db, id)) {
    return {
      ok: false,
      status: 409,
      code: "already-exists",
      error: `An agent or autonomic with id "${id}" already exists.`,
    };
  }

  const name = asOptionalString(input.name);
  if (!name) {
    return { ok: false, status: 400, code: "invalid-name", error: 'Field "name" must be a non-empty string.' };
  }

  const explicitProvider = asOptionalString(input.provider);
  const saved = savedRunDefaults(db);
  const providerRes = resolveProviderForModel(explicitProvider, asOptionalString(input.model), saved.provider);
  if (!providerRes.ok) return providerRes;
  const provider = providerRes.provider;
  // Saved Settings fill what the request left unset; a saved model only applies to the saved provider.
  const model = asOptionalString(input.model) ?? savedRunDefaults(db, { provider }).model;
  const description = asOptionalString(input.description);
  const systemPrompt = asOptionalString(input.soul) ?? asOptionalString(input.systemPrompt);
  const prompt = asOptionalString(input.prompt);
  const enabled = typeof input.enabled === "boolean" ? input.enabled : true;

  const triggerRes = validateAutonomicTrigger(input.trigger, id);
  if (!triggerRes.ok) return triggerRes;
  const trigger = triggerRes.trigger;

  const iterRes = validateMaxIterations(input.maxIterations);
  if (!iterRes.ok) return iterRes;
  const maxIterations = iterRes.value ?? DEFAULT_AUTONOMIC_MAX_ITERATIONS;

  const strategyRes = validateAutonomicStrategy(input.strategy);
  if (!strategyRes.ok) return strategyRes;

  const tierRes = validateAutonomicTierProfile(input.tierProfile);
  if (!tierRes.ok) return tierRes;

  const egressRes = validateAutonomicEgress(input.egress);
  if (!egressRes.ok) return egressRes;

  const budgetRes = validateBudget(input.budget);
  if (!budgetRes.ok) return budgetRes;
  const memoryRes = validateMemoryConfig(input.memory);
  if (!memoryRes.ok) return memoryRes;

  const notifRes = validateNotifications(input.notifications, { muted: false });
  if (!notifRes.ok) return notifRes;

  const mcpIdsRes = validateMcpServerIds(input.mcpServerIds);
  if (!mcpIdsRes.ok) return mcpIdsRes;
  const mcpServerIds = mcpIdsRes.value ?? [];

  const askBeforeRiskyTools =
    typeof input.askBeforeRiskyTools === "boolean" ? input.askBeforeRiskyTools : true;

  const dsaRes = validateDynamicSubAgents(input.dynamicSubAgents);
  if (!dsaRes.ok) return dsaRes;

  const roleRes = validateBotRole(input.role);
  if (!roleRes.ok) return roleRes;

  // A posture the request names wins; with no autonomy or manifest either, the saved Settings posture applies.
  const requestedPosture =
    parseToolPosture(input.toolPosture) ??
    (input.autonomy === undefined && !isRecord(input.manifest) ? saved.toolPosture : undefined);
  const autonomyInput =
    input.autonomy !== undefined
      ? input.autonomy
      : requestedPosture !== undefined
        ? autonomicAutonomyForPosture(requestedPosture)
        : undefined;

  const candidateManifest = buildCandidateManifest(
    id,
    name,
    description,
    provider,
    model,
    autonomyInput,
    input.manifest,
    trigger,
  );
  const compiledRes = await Effect.runPromise(compileManifestOrError(candidateManifest));
  if (!compiledRes.ok) return compiledRes;

  const schedule = trigger.mode === "schedule" ? (trigger.schedule ?? null) : null;
  const manifest = compiledRes.compiled.manifest;
  const effectivePosture = requestedPosture ?? postureFromAutonomicPolicy(summarizePolicy(compiledRes.compiled));
  const config: Record<string, unknown> = {
    provider,
    toolPosture: effectivePosture,
    maxIterations,
    askBeforeRiskyTools,
    ...(dsaRes.value !== undefined ? { dynamicSubAgents: dsaRes.value } : {}),
    ...(roleRes.value !== undefined ? { role: roleRes.value } : {}),
    notifications: notifRes.value,
    ...(mcpServerIds.length > 0 ? { mcpServerIds } : {}),
    ...(budgetRes.value ? { budget: budgetRes.value } : {}),
    memory: memoryRes.value,
    ...(strategyRes.value ? { strategy: strategyRes.value } : {}),
    ...(tierRes.value ? { tierProfile: tierRes.value } : {}),
    ...(egressRes.value ? { egress: egressRes.value } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    autonomic: { manifest, trigger } satisfies StoredAutonomicBlock,
  };

  createGatewayAgent(db, id, name, JSON.stringify(config), schedule, "gateway");
  ensureBotHomeSession(db, id);
  if (!enabled) {
    updateGatewayAgent(db, id, { status: "paused" });
  } else {
    gateway.startProcess(id, name, schedule, config);
  }

  const row = getGatewayAgent(db, id);
  if (!row) {
    return { ok: false, status: 404, code: "not-found", error: `Autonomic "${id}" could not be loaded after creation.` };
  }
  const entry = await rowToAutonomicEntry(row, undefined, undefined, EMPTY_AUTONOMIC_SUMMARY);
  if (!entry) {
    return { ok: false, status: 400, code: "invalid-manifest", error: "Failed to persist autonomic manifest." };
  }
  return { ok: true, entry };
}

/** Validate and update an existing configured Autonomic in `cortex_agents`. */
export async function updateAutonomic(
  db: AutonomicsDb,
  gateway: AutonomicsGateway,
  id: string,
  input: UpdateAutonomicInput,
): Promise<AutonomicMutationResult> {
  const row = getGatewayAgent(db, id);
  if (!row) {
    return { ok: false, status: 404, code: "not-found", error: `Autonomic "${id}" not found.` };
  }
  const currentConfig = parseAgentConfig(row.config);
  const currentBlock = extractAutonomicBlock(currentConfig);
  if (!currentBlock) {
    return { ok: false, status: 404, code: "not-found", error: `Agent "${id}" is not a configured autonomic.` };
  }

  const nextName = input.name !== undefined ? asOptionalString(input.name) : row.name;
  if (!nextName) {
    return { ok: false, status: 400, code: "invalid-name", error: 'Field "name" must be a non-empty string.' };
  }

  const nextDescription =
    input.description !== undefined ? asOptionalString(input.description) : asOptionalString(currentBlock.manifest.description);
  const explicitProvider = input.provider !== undefined ? asOptionalString(input.provider) : undefined;
  const currentProvider = asOptionalString(currentConfig.provider) ?? "anthropic";
  const nextModel =
    input.model !== undefined ? asOptionalString(input.model) : asOptionalString(currentConfig.model);
  const providerRes = resolveProviderForModel(explicitProvider, nextModel, currentProvider);
  if (!providerRes.ok) return providerRes;
  const nextProvider = providerRes.provider;
  const nextSystemPrompt =
    input.soul !== undefined
      ? asOptionalString(input.soul)
      : input.systemPrompt !== undefined
        ? asOptionalString(input.systemPrompt)
        : asOptionalString(currentConfig.systemPrompt);
  const nextPrompt =
    input.prompt !== undefined ? asOptionalString(input.prompt) : asOptionalString(currentConfig.prompt);

  let nextStatus: "active" | "paused" = row.status === "paused" ? "paused" : "active";
  if (typeof input.enabled === "boolean") {
    nextStatus = input.enabled ? "active" : "paused";
  } else if (input.status !== undefined) {
    if (input.status !== "active" && input.status !== "paused") {
      return { ok: false, status: 400, code: "invalid-status", error: 'Field "status" must be "active" or "paused".' };
    }
    nextStatus = input.status;
  }

  let nextTrigger = currentBlock.trigger;
  if (input.trigger !== undefined) {
    const triggerRes = validateAutonomicTrigger(input.trigger, id);
    if (!triggerRes.ok) return triggerRes;
    nextTrigger = triggerRes.trigger;
  }

  const iterRes = validateMaxIterations(input.maxIterations);
  if (!iterRes.ok) return iterRes;
  const nextMaxIterations = input.maxIterations !== undefined ? (iterRes.value ?? DEFAULT_AUTONOMIC_MAX_ITERATIONS) : readStoredMaxIterations(currentConfig);

  const strategyRes = validateAutonomicStrategy(input.strategy);
  if (!strategyRes.ok) return strategyRes;
  const nextStrategy = strategyRes.value === undefined ? readStoredStrategy(currentConfig) : strategyRes.value;

  const tierRes = validateAutonomicTierProfile(input.tierProfile);
  if (!tierRes.ok) return tierRes;
  const nextTierProfile = tierRes.value === undefined ? readStoredTierProfile(currentConfig) : tierRes.value;

  const egressRes = validateAutonomicEgress(input.egress);
  if (!egressRes.ok) return egressRes;
  const nextEgress = egressRes.value === undefined ? readStoredEgress(currentConfig) : egressRes.value;

  const budgetRes = validateBudget(input.budget);
  if (!budgetRes.ok) return budgetRes;
  const nextBudget = budgetRes.value === undefined ? readStoredBudget(currentConfig) : budgetRes.value;

  const notifRes = validateNotifications(input.notifications, readStoredNotifications(currentConfig));
  if (!notifRes.ok) return notifRes;

  const mcpIdsRes = validateMcpServerIds(input.mcpServerIds);
  if (!mcpIdsRes.ok) return mcpIdsRes;
  const nextMcpServerIds = mcpIdsRes.value !== undefined ? mcpIdsRes.value : readStoredMcpServerIds(currentConfig);

  const nextAskBeforeRiskyTools = typeof input.askBeforeRiskyTools === "boolean" ? input.askBeforeRiskyTools : currentConfig.askBeforeRiskyTools !== false;

  const dsaRes = validateDynamicSubAgents(input.dynamicSubAgents);
  if (!dsaRes.ok) return dsaRes;
  const roleRes = validateBotRole(input.role);
  if (!roleRes.ok) return roleRes;
  const memRes = validateMemoryConfig(input.memory, readStoredMemory(currentConfig));
  if (!memRes.ok) return memRes;

  const requestedPosture = parseToolPosture(input.toolPosture);
  const autonomySource =
    input.autonomy !== undefined
      ? input.autonomy
      : requestedPosture !== undefined
        ? autonomicAutonomyForPosture(requestedPosture)
        : currentBlock.manifest.autonomy;
  const candidateManifest = buildCandidateManifest(id, nextName, nextDescription, nextProvider, nextModel, autonomySource, input.manifest, nextTrigger);
  const compiledRes = await Effect.runPromise(compileManifestOrError(candidateManifest));
  if (!compiledRes.ok) return compiledRes;

  const schedule = nextTrigger.mode === "schedule" ? (nextTrigger.schedule ?? null) : null;
  const effectivePosture =
    requestedPosture ??
    parseToolPosture(currentConfig.toolPosture) ??
    postureFromAutonomicPolicy(summarizePolicy(compiledRes.compiled));
  const nextConfig: Record<string, unknown> = {
    ...currentConfig,
    provider: nextProvider,
    toolPosture: effectivePosture,
    maxIterations: nextMaxIterations,
    askBeforeRiskyTools: nextAskBeforeRiskyTools,
    ...(dsaRes.value !== undefined ? { dynamicSubAgents: dsaRes.value } : {}),
    ...(roleRes.value !== undefined ? { role: roleRes.value } : {}),
    notifications: notifRes.value,
    ...(nextMcpServerIds.length > 0 ? { mcpServerIds: nextMcpServerIds } : {}),
    ...(nextBudget ? { budget: nextBudget } : {}),
    memory: memRes.value,
    ...(nextStrategy ? { strategy: nextStrategy } : {}),
    ...(nextTierProfile ? { tierProfile: nextTierProfile } : {}),
    ...(nextEgress ? { egress: nextEgress } : {}),
    ...(nextModel !== undefined ? { model: nextModel } : {}),
    ...(nextSystemPrompt !== undefined ? { systemPrompt: nextSystemPrompt } : {}),
    ...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
    autonomic: { manifest: compiledRes.compiled.manifest, trigger: nextTrigger } satisfies StoredAutonomicBlock,
  };
  if (nextBudget === null) delete nextConfig.budget;
  if (nextStrategy === null) delete nextConfig.strategy;
  if (nextTierProfile === null) delete nextConfig.tierProfile;
  if (nextEgress === null) delete nextConfig.egress;
  if (nextMcpServerIds.length === 0) delete nextConfig.mcpServerIds;
  if (input.model === null || input.model === "") delete nextConfig.model;
  if (input.systemPrompt === null || input.systemPrompt === "") delete nextConfig.systemPrompt;
  if (input.prompt === null || input.prompt === "") delete nextConfig.prompt;

  updateGatewayAgent(db, id, {
    name: nextName,
    config: JSON.stringify(nextConfig),
    status: nextStatus,
    schedule,
  });
  syncBotHomeSessionConfig(db, id);

  if (nextStatus === "active") {
    gateway.startProcess(id, nextName, schedule, nextConfig);
  } else {
    gateway.stopProcess(id);
  }

  const updatedRow = getGatewayAgent(db, id);
  if (!updatedRow) {
    return { ok: false, status: 404, code: "not-found", error: `Autonomic "${id}" not found.` };
  }
  const proc = gateway.listProcesses().find((p) => p.agentId === id);
  const workersRes = listBotWorkers(db, id);
  const entry = await rowToAutonomicEntry(updatedRow, runTotalsByAgent(db).get(id), proc, EMPTY_AUTONOMIC_SUMMARY, workersRes.ok ? workersRes.workers : []);
  if (!entry) {
    return { ok: false, status: 400, code: "invalid-manifest", error: "Failed to reload updated autonomic." };
  }
  return { ok: true, entry };
}

/** Stop and delete a configured Autonomic from `cortex_agents`. */
export function deleteAutonomic(
  db: AutonomicsDb,
  gateway: AutonomicsGateway,
  id: string,
): { ok: true; id: string } | AutonomicMutationError {
  const row = getGatewayAgent(db, id);
  if (!row) {
    return { ok: false, status: 404, code: "not-found", error: `Autonomic "${id}" not found.` };
  }
  const config = parseAgentConfig(row.config);
  if (!extractAutonomicBlock(config)) {
    return { ok: false, status: 404, code: "not-found", error: `Agent "${id}" is not a configured autonomic.` };
  }
  gateway.stopProcess(id);
  deleteGatewayAgent(db, id);
  gateway.agentRemoved(id);
  return { ok: true, id };
}
