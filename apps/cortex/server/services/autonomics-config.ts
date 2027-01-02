/**
 * Pure validation and config-parsing helpers for Cortex Autonomics (`services/autonomics.ts`).
 *
 * Persists Bot Settings fields (`maxIterations`, `askBeforeRiskyTools`, `budget`,
 * `notifications`) directly inside the existing `cortex_agents.config` JSON
 * without requiring any schema migration.
 */
import { parseCron } from "@reactive-agents/gateway";
import type { BotHomeManifest } from "@reactive-agents/runtime";
import { parseSubAgentPolicy, type CortexDynamicSubAgentsConfig } from "./cortex-agent-config.js";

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

/** Per-bot notification preferences stored in `cortex_agents.config.notifications`. */
export interface AutonomicNotificationsConfig {
  readonly muted: boolean;
}

/** Per-run / daily spend and token caps stored in `cortex_agents.config.budget`. */
export interface AutonomicBudgetConfig {
  readonly costLimit?: number;
  readonly dailyCostLimit?: number;
  readonly tokenLimit?: number;
}

/** Memory defaults stored in `cortex_agents.config.memory`. */
export interface AutonomicMemoryConfig {
  readonly enabled: boolean;
  readonly pinnedCore: boolean;
  readonly autoTidy: boolean;
}

export const DEFAULT_AUTONOMIC_MEMORY: AutonomicMemoryConfig = {
  enabled: true,
  pinnedCore: true,
  autoTidy: true,
};

/** Default maximum reasoning iterations for an autonomic when not explicitly configured. */
export const DEFAULT_AUTONOMIC_MAX_ITERATIONS = 25;

/** Validation error returned by create/update operations. */
export type AutonomicValidationError = {
  readonly ok: false;
  readonly status: 400 | 404 | 409;
  readonly code: string;
  readonly error: string;
};

const AUTONOMIC_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const VALID_TRIGGER_MODES: ReadonlySet<string> = new Set(["manual", "schedule", "event"]);
const OLLAMA_TAG_RE = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/i;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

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
  if (
    !m.includes("/") &&
    !lower.startsWith("anthropic.") &&
    !lower.startsWith("amazon.") &&
    !lower.startsWith("meta.") &&
    OLLAMA_TAG_RE.test(m)
  ) {
    return "ollama";
  }
  return undefined;
}

export function resolveProviderForModel(
  explicitProvider: string | undefined,
  model: string | undefined,
  fallbackProvider: string,
): { ok: true; provider: string } | AutonomicValidationError {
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

function asNonNegativeMs(
  value: unknown,
  field: string,
): { ok: true; value?: number } | AutonomicValidationError {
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
export function validateAutonomicId(
  raw: unknown,
): { ok: true; id: string } | AutonomicValidationError {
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
): { ok: true; trigger: AutonomicTriggerConfig } | AutonomicValidationError {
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

export function validateMaxIterations(
  raw: unknown,
): { ok: true; value?: number } | AutonomicValidationError {
  if (raw === undefined || raw === null || raw === "") return { ok: true };
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1 || raw > 200) {
    return {
      ok: false,
      status: 400,
      code: "invalid-max-iterations",
      error: 'Field "maxIterations" must be an integer between 1 and 200.',
    };
  }
  return { ok: true, value: raw };
}

export function validateBudget(
  raw: unknown,
): { ok: true; value: AutonomicBudgetConfig | null | undefined } | AutonomicValidationError {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (!isRecord(raw)) {
    return { ok: false, status: 400, code: "invalid-budget", error: 'Field "budget" must be an object or null.' };
  }
  let costLimit: number | undefined;
  if (raw.costLimit !== undefined && raw.costLimit !== null && raw.costLimit !== "") {
    if (typeof raw.costLimit !== "number" || !Number.isFinite(raw.costLimit) || raw.costLimit <= 0) {
      return { ok: false, status: 400, code: "invalid-budget", error: 'Field "budget.costLimit" must be a positive number.' };
    }
    costLimit = raw.costLimit;
  }
  let dailyCostLimit: number | undefined;
  if (raw.dailyCostLimit !== undefined && raw.dailyCostLimit !== null && raw.dailyCostLimit !== "") {
    if (typeof raw.dailyCostLimit !== "number" || !Number.isFinite(raw.dailyCostLimit) || raw.dailyCostLimit <= 0) {
      return { ok: false, status: 400, code: "invalid-budget", error: 'Field "budget.dailyCostLimit" must be a positive number.' };
    }
    dailyCostLimit = raw.dailyCostLimit;
  }
  let tokenLimit: number | undefined;
  if (raw.tokenLimit !== undefined && raw.tokenLimit !== null && raw.tokenLimit !== "") {
    if (typeof raw.tokenLimit !== "number" || !Number.isFinite(raw.tokenLimit) || raw.tokenLimit <= 0) {
      return { ok: false, status: 400, code: "invalid-budget", error: 'Field "budget.tokenLimit" must be a positive number.' };
    }
    tokenLimit = Math.floor(raw.tokenLimit);
  }
  if (costLimit === undefined && dailyCostLimit === undefined && tokenLimit === undefined) return { ok: true, value: null };
  return {
    ok: true,
    value: {
      ...(costLimit !== undefined ? { costLimit } : {}),
      ...(dailyCostLimit !== undefined ? { dailyCostLimit } : {}),
      ...(tokenLimit !== undefined ? { tokenLimit } : {}),
    },
  };
}

export function validateMemoryConfig(
  raw: unknown,
  current: AutonomicMemoryConfig = DEFAULT_AUTONOMIC_MEMORY,
): { ok: true; value: AutonomicMemoryConfig } | AutonomicValidationError {
  if (raw === undefined || raw === null) return { ok: true, value: current };
  if (!isRecord(raw)) {
    return { ok: false, status: 400, code: "invalid-memory", error: 'Field "memory" must be an object.' };
  }
  return {
    ok: true,
    value: {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : current.enabled,
      pinnedCore: typeof raw.pinnedCore === "boolean" ? raw.pinnedCore : current.pinnedCore,
      autoTidy: typeof raw.autoTidy === "boolean" ? raw.autoTidy : current.autoTidy,
    },
  };
}

export function readStoredMemory(config: Record<string, unknown>): AutonomicMemoryConfig {
  if (!isRecord(config.memory)) return DEFAULT_AUTONOMIC_MEMORY;
  return {
    enabled: typeof config.memory.enabled === "boolean" ? config.memory.enabled : DEFAULT_AUTONOMIC_MEMORY.enabled,
    pinnedCore: typeof config.memory.pinnedCore === "boolean" ? config.memory.pinnedCore : DEFAULT_AUTONOMIC_MEMORY.pinnedCore,
    autoTidy: typeof config.memory.autoTidy === "boolean" ? config.memory.autoTidy : DEFAULT_AUTONOMIC_MEMORY.autoTidy,
  };
}

export function readStoredMaxIterations(config: Record<string, unknown>): number {
  const v = config.maxIterations;
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 200 ? v : DEFAULT_AUTONOMIC_MAX_ITERATIONS;
}

export function readStoredBudget(config: Record<string, unknown>): AutonomicBudgetConfig | null {
  if (!isRecord(config.budget)) return null;
  const costLimit =
    typeof config.budget.costLimit === "number" && Number.isFinite(config.budget.costLimit) && config.budget.costLimit > 0
      ? config.budget.costLimit
      : undefined;
  const dailyCostLimit =
    typeof config.budget.dailyCostLimit === "number" && Number.isFinite(config.budget.dailyCostLimit) && config.budget.dailyCostLimit > 0
      ? config.budget.dailyCostLimit
      : undefined;
  const tokenLimit =
    typeof config.budget.tokenLimit === "number" && Number.isFinite(config.budget.tokenLimit) && config.budget.tokenLimit > 0
      ? Math.floor(config.budget.tokenLimit)
      : undefined;
  if (costLimit === undefined && dailyCostLimit === undefined && tokenLimit === undefined) return null;
  return {
    ...(costLimit !== undefined ? { costLimit } : {}),
    ...(dailyCostLimit !== undefined ? { dailyCostLimit } : {}),
    ...(tokenLimit !== undefined ? { tokenLimit } : {}),
  };
}

export function readStoredNotifications(config: Record<string, unknown>): AutonomicNotificationsConfig {
  const raw = isRecord(config.notifications) ? config.notifications : undefined;
  return { muted: raw?.muted === true };
}

export function validateNotifications(
  raw: unknown,
  current: AutonomicNotificationsConfig,
): { ok: true; value: AutonomicNotificationsConfig } | AutonomicValidationError {
  if (raw === undefined) return { ok: true, value: current };
  if (!isRecord(raw)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-notifications",
      error: 'Field "notifications" must be an object.',
    };
  }
  if (raw.muted !== undefined && typeof raw.muted !== "boolean") {
    return {
      ok: false,
      status: 400,
      code: "invalid-notifications",
      error: 'Field "notifications.muted" must be a boolean.',
    };
  }
  return {
    ok: true,
    value: { muted: raw.muted !== undefined ? raw.muted : current.muted },
  };
}

/** Read persisted per-bot MCP / connector server IDs from `cortex_agents.config.mcpServerIds`. */
export function readStoredMcpServerIds(config: Record<string, unknown>): readonly string[] {
  const raw = config.mcpServerIds;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Validate an incoming `mcpServerIds` array for per-bot channel/connector binding. */
export function validateMcpServerIds(
  raw: unknown,
): { ok: true; value?: readonly string[] } | AutonomicValidationError {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-mcp-server-ids",
      error: 'Field "mcpServerIds" must be an array of MCP server IDs.',
    };
  }
  if (raw.length > 50) {
    return {
      ok: false,
      status: 400,
      code: "invalid-mcp-server-ids",
      error: 'Field "mcpServerIds" cannot exceed 50 server bindings.',
    };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      return {
        ok: false,
        status: 400,
        code: "invalid-mcp-server-ids",
        error: 'Each entry in "mcpServerIds" must be a non-empty string.',
      };
    }
    const trimmed = item.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return { ok: true, value: out };
}

/**
 * Validate an incoming `dynamicSubAgents` field (boolean or `{ enabled: boolean }`).
 */
export function validateDynamicSubAgents(
  raw: unknown,
): { ok: true; value?: boolean | CortexDynamicSubAgentsConfig } | AutonomicValidationError {
  if (raw === undefined) return { ok: true };
  if (typeof raw === "boolean") return { ok: true, value: raw };
  if (isRecord(raw) && typeof raw.enabled === "boolean") {
    if (raw.enabled === false) return { ok: true, value: false };
    const maxIterations =
      typeof raw.maxIterations === "number" && Number.isFinite(raw.maxIterations) && raw.maxIterations > 0
        ? raw.maxIterations
        : undefined;
    const maxRecursionDepth =
      typeof raw.maxRecursionDepth === "number" && Number.isFinite(raw.maxRecursionDepth) && raw.maxRecursionDepth > 0
        ? raw.maxRecursionDepth
        : undefined;
    const policy = parseSubAgentPolicy(raw);
    if (
      maxIterations === undefined &&
      maxRecursionDepth === undefined &&
      Object.keys(policy).length === 0
    ) {
      return { ok: true, value: true };
    }
    return {
      ok: true,
      value: {
        enabled: true,
        ...(maxIterations !== undefined ? { maxIterations } : {}),
        ...(maxRecursionDepth !== undefined ? { maxRecursionDepth } : {}),
        ...policy,
      },
    };
  }
  return {
    ok: false,
    status: 400,
    code: "invalid-dynamic-subagents",
    error: 'Field "dynamicSubAgents" must be a boolean or { enabled: boolean }.',
  };
}

/** Supported fleet role persisted on an Autonomic (`cortex_agents.config.role`). */
export type StoredBotRole = "specialist" | "orchestrator";

/**
 * Resolve a Bot's effective fleet role from its stored config (and optional `agentId`).
 * Explicit `config.role` (`"orchestrator"` | `"specialist"`) always wins.
 * Legacy orchestrator bots created before role persistence (with `config.archetype === "orchestrator"`
 * or `agentId === "orchestrator"` and no explicit `role`) resolve cleanly to `"orchestrator"`
 * without affecting specialist bots.
 */
export function resolveBotRole(
  config: Readonly<Record<string, unknown>>,
  agentId?: string,
): StoredBotRole {
  if (config.role === "orchestrator") return "orchestrator";
  if (config.role === "specialist") return "specialist";
  if (config.archetype === "orchestrator") return "orchestrator";
  if (typeof agentId === "string" && agentId.trim().toLowerCase() === "orchestrator") {
    return "orchestrator";
  }
  return "specialist";
}

/** Validate optional `role` on Autonomic create/update requests. */
export function validateBotRole(
  raw: unknown,
): { readonly ok: true; readonly value: StoredBotRole | undefined } | AutonomicValidationError {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: undefined };
  }
  if (raw === "orchestrator" || raw === "specialist") {
    return { ok: true, value: raw };
  }
  return {
    ok: false,
    status: 400,
    code: "invalid-role",
    error: 'Field "role" must be "specialist" or "orchestrator".',
  };
}

/**
 * Resolve effective `CortexDynamicSubAgentsConfig` for a Bot's stored config.
 * Enabled when `config.dynamicSubAgents` is explicitly `true` / `{ enabled: true }`,
 * OR when the Bot resolves to role `"orchestrator"` and `dynamicSubAgents` was not
 * explicitly disabled (`false` / `{ enabled: false }`).
 */
export function resolveBotDynamicSubAgents(
  config: Record<string, unknown>,
  agentId?: string,
): CortexDynamicSubAgentsConfig | undefined {
  const raw = config.dynamicSubAgents;
  if (raw === false) return undefined;
  if (isRecord(raw)) {
    if (raw.enabled === false) return undefined;
    if (raw.enabled === true) {
      const maxIterations =
        typeof raw.maxIterations === "number" && Number.isFinite(raw.maxIterations) && raw.maxIterations > 0
          ? raw.maxIterations
          : undefined;
      const maxRecursionDepth =
        typeof raw.maxRecursionDepth === "number" && Number.isFinite(raw.maxRecursionDepth) && raw.maxRecursionDepth > 0
          ? raw.maxRecursionDepth
          : undefined;
      return {
        enabled: true,
        ...(maxIterations !== undefined ? { maxIterations } : {}),
        ...(maxRecursionDepth !== undefined ? { maxRecursionDepth } : {}),
        ...parseSubAgentPolicy(raw),
      };
    }
  }
  if (raw === true) return { enabled: true };
  if (resolveBotRole(config, agentId) === "orchestrator") return { enabled: true };
  return undefined;
}

/** Whether dynamic subagent spawning is effectively enabled for a Bot config. */
export function readStoredDynamicSubAgents(config: Record<string, unknown>, agentId?: string): boolean {
  return resolveBotDynamicSubAgents(config, agentId) !== undefined;
}

/** Stored payload under `cortex_agents.config.autonomic`. */
export interface StoredAutonomicBlock {
  readonly manifest: BotHomeManifest;
  readonly trigger: AutonomicTriggerConfig;
}

export function parseAgentConfig(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function extractAutonomicBlock(config: Record<string, unknown>): StoredAutonomicBlock | null {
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
