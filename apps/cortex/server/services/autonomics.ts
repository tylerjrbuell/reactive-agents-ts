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
} from "@reactive-agents/runtime";
import { parseCron } from "@reactive-agents/gateway";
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
import {
  autonomicAutonomyForPosture,
  parseToolPosture,
  postureFromAutonomicPolicy,
  type ToolPosture,
} from "./tool-posture.js";

/** SQLite database handle matching the existing `db/queries.ts` functions (avoids adding new `bun:sqlite` imports). */
export type AutonomicsDb = Parameters<typeof getGatewayAgents>[0];

/** Supported trigger modes for an Autonomic configured in Cortex. */
export type AutonomicTriggerMode = "manual" | "schedule" | "event";

/** Validated trigger configuration stored alongside the `BotHomeManifest`. */
export interface AutonomicTriggerConfig {
  readonly mode: AutonomicTriggerMode;
  readonly schedule?: string;
  readonly event?: string;
  readonly ruleId?: string;
  readonly dedupeTtlMs?: number;
  readonly debounceMs?: number;
}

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
  readonly systemPrompt: string | null;
  readonly prompt: string | null;
  readonly trigger: AutonomicTriggerConfig | null;
  readonly schedule: string | null;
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
export type AutonomicMutationError =
  | { readonly ok: false; readonly status: 400 | 404 | 409; readonly code: string; readonly error: string };

/** Successful mutation result carrying the updated `AutonomicEntry`. */
export type AutonomicMutationResult =
  | { readonly ok: true; readonly entry: AutonomicEntry }
  | AutonomicMutationError;

/** Input accepted by {@link createAutonomic}. */
export interface CreateAutonomicInput {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly description?: unknown;
  readonly systemPrompt?: unknown;
  readonly prompt?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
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
  readonly systemPrompt?: unknown;
  readonly prompt?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly enabled?: unknown;
  readonly status?: unknown;
  readonly toolPosture?: unknown;
  readonly autonomy?: unknown;
  readonly manifest?: unknown;
  readonly trigger?: unknown;
}

const AUTONOMIC_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VALID_TRIGGER_MODES: ReadonlySet<string> = new Set(["manual", "schedule", "event"]);
const OLLAMA_TAG_RE = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/i;

/**
 * Best-effort provider inference for unambiguous model IDs so changing `model`
 * without `provider` never leaves a broken mismatched default (e.g. `anthropic` + `qwen3:8b`).
 */
export function inferProviderForModel(model: string | undefined): string | undefined {
  const m = model?.trim();
  if (!m) return undefined;
  const lower = m.toLowerCase();
  if (lower.startsWith("claude-")) return "anthropic";
  if (lower.startsWith("gemini-")) return "gemini";
  if (
    lower.startsWith("gpt-") ||
    lower.startsWith("chatgpt-") ||
    /^o[134](?:-|$)/.test(lower)
  ) {
    return "openai";
  }
  if (!m.includes("/") && !lower.startsWith("anthropic.") && !lower.startsWith("amazon.") && !lower.startsWith("meta.") && OLLAMA_TAG_RE.test(m)) {
    return "ollama";
  }
  return undefined;
}

function resolveProviderForModel(
  explicitProvider: string | undefined,
  model: string | undefined,
  fallbackProvider: string,
): { ok: true; provider: string } | AutonomicMutationError {
  const inferred = inferProviderForModel(model);
  if (explicitProvider !== undefined) {
    if (inferred !== undefined && inferred !== explicitProvider) {
      return {
        ok: false,
        status: 400,
        code: "provider-model-mismatch",
        error: `Model "${model}" belongs to provider "${inferred}", not "${explicitProvider}". Pass provider "${inferred}" or choose a ${explicitProvider} model.`,
      };
    }
    return { ok: true, provider: explicitProvider };
  }
  return { ok: true, provider: inferred ?? fallbackProvider };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNonNegativeMs(value: unknown, field: string): { ok: true; value?: number } | AutonomicMutationError {
  if (value === undefined || value === null || value === "") return { ok: true };
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return {
      ok: false,
      status: 400,
      code: "invalid-trigger",
      error: `Trigger field "${field}" must be a non-negative finite number.`,
    };
  }
  return { ok: true, value: Math.floor(value) };
}

/** Validate an Autonomic id slug (matching CLI/BotHome conventions). */
export function validateAutonomicId(raw: unknown): { ok: true; id: string } | AutonomicMutationError {
  if (typeof raw !== "string") {
    return { ok: false, status: 400, code: "invalid-id", error: 'Field "id" must be a string.' };
  }
  const id = raw.trim();
  if (!AUTONOMIC_ID_RE.test(id)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-id",
      error: 'Field "id" must be 1–64 lowercase letters, digits, hyphens, or underscores, starting with a letter or digit.',
    };
  }
  return { ok: true, id };
}

/** Validate and normalize a trigger configuration. */
export function validateAutonomicTrigger(
  raw: unknown,
  agentId: string,
): { ok: true; trigger: AutonomicTriggerConfig } | AutonomicMutationError {
  if (raw === undefined || raw === null) {
    return { ok: true, trigger: { mode: "manual" } };
  }
  if (!isRecord(raw)) {
    return { ok: false, status: 400, code: "invalid-trigger", error: 'Field "trigger" must be an object.' };
  }
  const mode = typeof raw.mode === "string" ? raw.mode.trim() : "manual";
  if (!VALID_TRIGGER_MODES.has(mode)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-trigger",
      error: 'Trigger "mode" must be one of: manual, schedule, event.',
    };
  }

  const dedupe = asNonNegativeMs(raw.dedupeTtlMs, "dedupeTtlMs");
  if (!dedupe.ok) return dedupe;
  const debounce = asNonNegativeMs(raw.debounceMs, "debounceMs");
  if (!debounce.ok) return debounce;

  if (mode === "schedule") {
    const schedule = asOptionalString(raw.schedule);
    if (!schedule) {
      return {
        ok: false,
        status: 400,
        code: "invalid-trigger",
        error: 'Schedule trigger requires a non-empty cron expression in "trigger.schedule".',
      };
    }
    if (!parseCron(schedule)) {
      return {
        ok: false,
        status: 400,
        code: "invalid-trigger",
        error: `Invalid cron expression "${schedule}". Expected 5-field cron (e.g. "0 9 * * 1-5").`,
      };
    }
    return {
      ok: true,
      trigger: {
        mode: "schedule",
        schedule,
        ...(dedupe.value !== undefined ? { dedupeTtlMs: dedupe.value } : {}),
        ...(debounce.value !== undefined ? { debounceMs: debounce.value } : {}),
      },
    };
  }

  if (mode === "event") {
    const event = asOptionalString(raw.event);
    if (!event) {
      return {
        ok: false,
        status: 400,
        code: "invalid-trigger",
        error: 'Event trigger requires a non-empty event name in "trigger.event".',
      };
    }
    const ruleId = asOptionalString(raw.ruleId) ?? `${agentId}-event`;
    return {
      ok: true,
      trigger: {
        mode: "event",
        event,
        ruleId,
        ...(dedupe.value !== undefined ? { dedupeTtlMs: dedupe.value } : {}),
        ...(debounce.value !== undefined ? { debounceMs: debounce.value } : {}),
      },
    };
  }

  return { ok: true, trigger: { mode: "manual" } };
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
  const trigger: AutonomicTriggerConfig = {
    mode,
    ...(schedule !== undefined ? { schedule } : {}),
    ...(event !== undefined ? { event } : {}),
    ...(ruleId !== undefined ? { ruleId } : {}),
    ...(typeof triggerRaw.dedupeTtlMs === "number" ? { dedupeTtlMs: triggerRaw.dedupeTtlMs } : {}),
    ...(typeof triggerRaw.debounceMs === "number" ? { debounceMs: triggerRaw.debounceMs } : {}),
  };
  return { manifest: raw.manifest as BotHomeManifest, trigger };
}

function wakeModeForTrigger(trigger: AutonomicTriggerConfig): "event-driven" | "scheduled" | "hybrid" {
  if (trigger.mode === "schedule") return "scheduled";
  return "event-driven";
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
  const autonomy: BotHomeAutonomy =
    baseAutonomy.wake !== undefined
      ? baseAutonomy
      : { ...baseAutonomy, wake: { enabled: true, mode: wakeModeForTrigger(trigger) } };

  return {
    schemaVersion: BOT_HOME_SCHEMA_VERSION,
    id,
    name,
    ...(description !== undefined ? { description } : {}),
    autonomy,
    ...(model !== undefined
      ? { models: { workModel: { provider, model } } }
      : {}),
  };
}

function compileManifestOrError(
  candidate: unknown,
): Effect.Effect<{ ok: true; compiled: CompiledBotHomePolicy } | AutonomicMutationError, never> {
  return Effect.either(compileBotHomePolicy(candidate)).pipe(
    Effect.map((res) => {
      if (Either.isLeft(res)) {
        const err = res.left;
        return {
          ok: false as const,
          status: 400 as const,
          code: err.reason,
          error: err.message,
        };
      }
      return { ok: true as const, compiled: res.right };
    }),
  );
}

async function rowToAutonomicEntry(
  row: GatewayAgentRow,
  totals: AgentRunTotals | undefined,
  proc: { running: boolean; lastFiredAt: number | null } | undefined,
  summary: AutonomicRunSummary,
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
    systemPrompt: asOptionalString(config.systemPrompt) ?? null,
    prompt: asOptionalString(config.prompt) ?? null,
    trigger: effectiveTrigger,
    schedule: row.schedule,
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

  const entries: AutonomicEntry[] = [];
  const seenIds = new Set<string>();

  for (const row of getGatewayAgents(db)) {
    const summary = summaryMap.get(row.agent_id) ?? EMPTY_AUTONOMIC_SUMMARY;
    const entry = await rowToAutonomicEntry(row, totalsMap.get(row.agent_id), procsMap.get(row.agent_id), summary);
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
      systemPrompt: null,
      prompt: null,
      trigger: null,
      schedule: null,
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
  const model = asOptionalString(input.model);
  const providerRes = resolveProviderForModel(explicitProvider, model, "anthropic");
  if (!providerRes.ok) return providerRes;
  const provider = providerRes.provider;
  const description = asOptionalString(input.description);
  const systemPrompt = asOptionalString(input.systemPrompt);
  const prompt = asOptionalString(input.prompt);
  const enabled = typeof input.enabled === "boolean" ? input.enabled : true;

  const triggerRes = validateAutonomicTrigger(input.trigger, id);
  if (!triggerRes.ok) return triggerRes;
  const trigger = triggerRes.trigger;

  const requestedPosture = parseToolPosture(input.toolPosture);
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
    ...(model !== undefined ? { model } : {}),
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    autonomic: { manifest, trigger } satisfies StoredAutonomicBlock,
  };

  createGatewayAgent(db, id, name, JSON.stringify(config), schedule, "gateway");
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
    input.systemPrompt !== undefined ? asOptionalString(input.systemPrompt) : asOptionalString(currentConfig.systemPrompt);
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

  const requestedPosture = parseToolPosture(input.toolPosture);
  const autonomySource =
    input.autonomy !== undefined
      ? input.autonomy
      : requestedPosture !== undefined
        ? autonomicAutonomyForPosture(requestedPosture)
        : currentBlock.manifest.autonomy;
  const candidateManifest = buildCandidateManifest(
    id,
    nextName,
    nextDescription,
    nextProvider,
    nextModel,
    autonomySource,
    input.manifest,
    nextTrigger,
  );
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
    ...(nextModel !== undefined ? { model: nextModel } : {}),
    ...(nextSystemPrompt !== undefined ? { systemPrompt: nextSystemPrompt } : {}),
    ...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
    autonomic: { manifest: compiledRes.compiled.manifest, trigger: nextTrigger } satisfies StoredAutonomicBlock,
  };
  if (input.model === null || input.model === "") delete nextConfig.model;
  if (input.systemPrompt === null || input.systemPrompt === "") delete nextConfig.systemPrompt;
  if (input.prompt === null || input.prompt === "") delete nextConfig.prompt;

  updateGatewayAgent(db, id, {
    name: nextName,
    config: JSON.stringify(nextConfig),
    status: nextStatus,
    schedule,
  });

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
  const entry = await rowToAutonomicEntry(updatedRow, runTotalsByAgent(db).get(id), proc, EMPTY_AUTONOMIC_SUMMARY);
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
