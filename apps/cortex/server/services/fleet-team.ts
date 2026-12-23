/**
 * Shared Fleet Team & Governed Delegation service (Issue #470, Slice B-2).
 *
 * Single shared backend resource used by:
 * - `GET /api/autonomics/:id/team` & `PATCH /api/autonomics/:id/team`
 * - `GET /api/runs/:runId/delegations`
 * - `GET /api/autonomics/:id/home-chat` (inline `FleetDelegationCard` batches)
 * - Chat parity tools (`list_fleet_bots`, `get_bot_team`, `update_bot_team`)
 *
 * Enforces monotonic Tool Posture narrowing (`child ⊆ parent`):
 * `read-only` (0) <= `explicit` (1) <= `auto` (2). A `read-only` parent can
 * never grant `explicit` or `auto` to a peer Bot.
 */
import { Schema } from "effect";
import { getGatewayAgent, getGatewayAgents, updateGatewayAgent } from "../db/queries.js";
import { asOptionalString, isRecord, resolveBotRole } from "./autonomics-config.js";
import { readStoredTierProfile } from "./autonomics-policy.js";
import { syncBotHomeSessionConfig } from "./bot-home-chat.js";
import { isToolPostureNarrowerOrEqual, parseToolPosture, ToolPostureSchema, type ToolPosture } from "./tool-posture.js";
export {
  listBotDelegationBatches,
  listRunDelegations,
  recordDelegationLeg,
  type DelegationLegRecord,
  type DelegationLegStatus,
  type FleetDelegationBatch,
  type RecordDelegationLegInput,
  type RunDelegationsProjection,
} from "./fleet-delegations.js";
export {
  runGovernedDelegationPlan,
  toolPostureToDelegationPolicy,
  normalizeDelegationPattern,
  type DelegationPlanPatternInput,
  type PeerLegAssignmentInput,
  type RunDelegationPlanError,
  type RunDelegationPlanInput,
  type RunDelegationPlanResult,
  type RunDelegationPlanSuccess,
} from "./fleet-delegation-runner.js";

/** SQLite handle matching `db/queries.ts` (zero new `bun:sqlite` imports). */
export type FleetTeamDb = Parameters<typeof getGatewayAgents>[0];

/** Effect Schema for a Bot's fleet role. */
export const BotRoleSchema = Schema.Literal("specialist", "orchestrator");

/** Supported fleet roles aligned with Item 174 runtime contract. */
export type BotRole = Schema.Schema.Type<typeof BotRoleSchema>;

/** Effect Schema for built-in governed teamwork patterns. */
export const TeamworkPatternSchema = Schema.Literal("router", "fanout-synthesis", "maker-checker");

/** Built-in governed teamwork presets. */
export type TeamworkPattern = Schema.Schema.Type<typeof TeamworkPatternSchema>;

/** Effect Schema for governed fleet delegation verbs. */
export const DelegationVerbSchema = Schema.Literal("ask_bot", "delegate_to_bot", "run_team_fanout");

/** Governed delegation verbs an Orchestrator can grant to a peer. */
export type DelegationVerb = Schema.Schema.Type<typeof DelegationVerbSchema>;

/** Effect Schema for a per-peer delegation contract. */
export const PeerDelegationContractSchema = Schema.Struct({
  peerBotId: Schema.String,
  allowedVerbs: Schema.Array(DelegationVerbSchema),
  maxCostUsd: Schema.optional(Schema.Number),
  maxTokens: Schema.optional(Schema.Number),
  maxIterations: Schema.optional(Schema.Number),
  toolPosture: Schema.optional(ToolPostureSchema),
  requireApproval: Schema.optional(Schema.Boolean),
});

/** Per-peer delegation contract stored inside `BotTeamConfig.peers`. */
export type PeerDelegationContract = Schema.Schema.Type<typeof PeerDelegationContractSchema>;

/** Effect Schema for a Bot's governed team configuration. */
export const BotTeamConfigSchema = Schema.Struct({
  pattern: TeamworkPatternSchema,
  peers: Schema.Array(PeerDelegationContractSchema),
  maxParallelLegs: Schema.optional(Schema.Number),
});

/** Governed fleet team configuration stored on `cortex_agents.config.teamConfig`. */
export type BotTeamConfig = Schema.Schema.Type<typeof BotTeamConfigSchema>;

/** Compact fleet Bot summary returned by `list_fleet_bots`. */
export interface FleetBotSummary {
  readonly id: string;
  readonly name: string;
  readonly role: BotRole;
  readonly status: "active" | "paused";
  readonly toolPosture: ToolPosture;
  readonly provider: string | null;
  readonly model: string | null;
  readonly tierProfile: string | null;
  readonly pattern: TeamworkPattern | null;
  readonly peerCount: number;
}

/** Validation/lookup error returned by `getBotTeam` / `updateBotTeam`. */
export interface FleetTeamError {
  readonly ok: false;
  readonly status: 400 | 404;
  readonly code: string;
  readonly error: string;
}

/** Successful result returned by `getBotTeam` / `updateBotTeam`. */
export interface FleetTeamState {
  readonly ok: true;
  readonly botId: string;
  readonly role: BotRole;
  readonly parentPosture: ToolPosture;
  readonly teamConfig: BotTeamConfig | null;
}

export type FleetTeamResult = FleetTeamState | FleetTeamError;

/** Input accepted by `PATCH /api/autonomics/:id/team` and {@link updateBotTeam}. */
export interface UpdateBotTeamInput {
  readonly role?: unknown;
  readonly teamConfig?: unknown;
}

const VALID_ROLES = new Set<string>(["specialist", "orchestrator"]);
const VALID_PATTERNS = new Set<string>(["router", "fanout-synthesis", "maker-checker"]);
const VALID_VERBS = new Set<string>(["ask_bot", "delegate_to_bot", "run_team_fanout"]);

/**
 * Check monotonic Tool Posture narrowing (`child ⊆ parent`), delegating to
 * `narrowApprovalPosture` from `@reactive-agents/tools` for canonical postures.
 */
export function isPostureNarrowerOrEqual(parent: ToolPosture, child: ToolPosture): boolean {
  return isToolPostureNarrowerOrEqual(parent, child);
}

function parseConfigJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isConfiguredAutonomic(config: Record<string, unknown>): boolean {
  return isRecord(config.autonomic) && isRecord(config.autonomic.manifest);
}

/** Read a Bot's persisted fleet role from `cortex_agents.config` (defaults to `"specialist"`). */
export function readStoredBotRole(
  config: Readonly<Record<string, unknown>>,
  agentId?: string,
): BotRole {
  return resolveBotRole(config, agentId);
}

/** Read a Bot's persisted `BotTeamConfig` from `cortex_agents.config`, or `null`. */
export function readStoredBotTeam(config: Readonly<Record<string, unknown>>): BotTeamConfig | null {
  const raw = config.teamConfig;
  if (!isRecord(raw)) return null;
  if (typeof raw.pattern !== "string" || !VALID_PATTERNS.has(raw.pattern)) return null;
  const rawPeers = Array.isArray(raw.peers) ? raw.peers : [];
  const peers: PeerDelegationContract[] = [];
  for (const item of rawPeers) {
    if (!isRecord(item)) continue;
    const peerBotId = asOptionalString(item.peerBotId);
    if (!peerBotId) continue;
    const verbs = Array.isArray(item.allowedVerbs)
      ? item.allowedVerbs.filter((v): v is DelegationVerb => typeof v === "string" && VALID_VERBS.has(v))
      : [];
    const posture = parseToolPosture(item.toolPosture);
    peers.push({
      peerBotId,
      allowedVerbs: verbs.length > 0 ? verbs : ["ask_bot"],
      ...(typeof item.maxCostUsd === "number" && Number.isFinite(item.maxCostUsd) && item.maxCostUsd > 0
        ? { maxCostUsd: item.maxCostUsd }
        : {}),
      ...(typeof item.maxTokens === "number" && Number.isFinite(item.maxTokens) && item.maxTokens > 0
        ? { maxTokens: Math.floor(item.maxTokens) }
        : {}),
      ...(typeof item.maxIterations === "number" && Number.isFinite(item.maxIterations) && item.maxIterations >= 1
        ? { maxIterations: Math.floor(item.maxIterations) }
        : {}),
      ...(posture !== undefined ? { toolPosture: posture } : {}),
      ...(typeof item.requireApproval === "boolean" ? { requireApproval: item.requireApproval } : {}),
    });
  }
  const maxParallelLegs =
    typeof raw.maxParallelLegs === "number" &&
    Number.isFinite(raw.maxParallelLegs) &&
    raw.maxParallelLegs >= 1
      ? Math.min(8, Math.floor(raw.maxParallelLegs))
      : undefined;

  return {
    pattern: raw.pattern as TeamworkPattern,
    peers,
    ...(maxParallelLegs !== undefined ? { maxParallelLegs } : {}),
  };
}

/** Validate a candidate `BotTeamConfig` against the parent Bot's `botId` and `parentPosture`. */
export function validateBotTeamConfig(
  raw: unknown,
  parentBotId: string,
  parentPosture: ToolPosture,
): { readonly ok: true; readonly value: BotTeamConfig | null } | FleetTeamError {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (!isRecord(raw)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-team-config",
      error: 'Field "teamConfig" must be an object or null.',
    };
  }
  if (typeof raw.pattern !== "string" || !VALID_PATTERNS.has(raw.pattern)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-team-pattern",
      error: 'Field "teamConfig.pattern" must be "router", "fanout-synthesis", or "maker-checker".',
    };
  }
  let maxParallelLegs: number | undefined;
  if (raw.maxParallelLegs !== undefined && raw.maxParallelLegs !== null) {
    if (
      typeof raw.maxParallelLegs !== "number" ||
      !Number.isFinite(raw.maxParallelLegs) ||
      !Number.isInteger(raw.maxParallelLegs) ||
      raw.maxParallelLegs < 1 ||
      raw.maxParallelLegs > 8
    ) {
      return {
        ok: false,
        status: 400,
        code: "invalid-max-parallel-legs",
        error: 'Field "teamConfig.maxParallelLegs" must be an integer between 1 and 8.',
      };
    }
    maxParallelLegs = raw.maxParallelLegs;
  }

  if (!Array.isArray(raw.peers)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-peers",
      error: 'Field "teamConfig.peers" must be an array.',
    };
  }

  const seenPeers = new Set<string>();
  const peers: PeerDelegationContract[] = [];

  for (const item of raw.peers) {
    if (!isRecord(item)) {
      return {
        ok: false,
        status: 400,
        code: "invalid-peer-contract",
        error: "Each peer contract in teamConfig.peers must be an object.",
      };
    }
    const peerBotId = asOptionalString(item.peerBotId);
    if (!peerBotId) {
      return {
        ok: false,
        status: 400,
        code: "invalid-peer-id",
        error: 'Each peer contract requires a non-empty "peerBotId".',
      };
    }
    if (peerBotId === parentBotId) {
      return {
        ok: false,
        status: 400,
        code: "self-delegation-rejected",
        error: `Bot "${parentBotId}" cannot delegate to itself.`,
      };
    }
    if (seenPeers.has(peerBotId)) {
      return {
        ok: false,
        status: 400,
        code: "duplicate-peer-id",
        error: `Duplicate peerBotId "${peerBotId}" in teamConfig.peers.`,
      };
    }
    seenPeers.add(peerBotId);

    if (!Array.isArray(item.allowedVerbs) || item.allowedVerbs.length === 0) {
      return {
        ok: false,
        status: 400,
        code: "invalid-allowed-verbs",
        error: `Peer "${peerBotId}" must specify at least one allowed verb.`,
      };
    }
    const allowedVerbs: DelegationVerb[] = [];
    for (const v of item.allowedVerbs) {
      if (typeof v !== "string" || !VALID_VERBS.has(v)) {
        return {
          ok: false,
          status: 400,
          code: "invalid-allowed-verbs",
          error: `Peer "${peerBotId}" has unsupported delegation verb "${String(v)}".`,
        };
      }
      if (!allowedVerbs.includes(v as DelegationVerb)) {
        allowedVerbs.push(v as DelegationVerb);
      }
    }

    let maxCostUsd: number | undefined;
    if (item.maxCostUsd !== undefined && item.maxCostUsd !== null) {
      if (typeof item.maxCostUsd !== "number" || !Number.isFinite(item.maxCostUsd) || item.maxCostUsd <= 0) {
        return {
          ok: false,
          status: 400,
          code: "invalid-peer-budget",
          error: `Peer "${peerBotId}" maxCostUsd must be a positive number.`,
        };
      }
      maxCostUsd = item.maxCostUsd;
    }

    let maxTokens: number | undefined;
    if (item.maxTokens !== undefined && item.maxTokens !== null) {
      if (
        typeof item.maxTokens !== "number" ||
        !Number.isFinite(item.maxTokens) ||
        !Number.isInteger(item.maxTokens) ||
        item.maxTokens <= 0
      ) {
        return {
          ok: false,
          status: 400,
          code: "invalid-peer-tokens",
          error: `Peer "${peerBotId}" maxTokens must be a positive integer.`,
        };
      }
      maxTokens = item.maxTokens;
    }

    let maxIterations: number | undefined;
    if (item.maxIterations !== undefined && item.maxIterations !== null) {
      if (
        typeof item.maxIterations !== "number" ||
        !Number.isFinite(item.maxIterations) ||
        !Number.isInteger(item.maxIterations) ||
        item.maxIterations < 1 ||
        item.maxIterations > 50
      ) {
        return {
          ok: false,
          status: 400,
          code: "invalid-peer-iterations",
          error: `Peer "${peerBotId}" maxIterations must be an integer between 1 and 50.`,
        };
      }
      maxIterations = item.maxIterations;
    }

    let toolPosture: ToolPosture | undefined;
    if (item.toolPosture !== undefined && item.toolPosture !== null) {
      const parsed = parseToolPosture(item.toolPosture);
      if (!parsed) {
        return {
          ok: false,
          status: 400,
          code: "invalid-peer-posture",
          error: `Peer "${peerBotId}" toolPosture must be one of "read-only", "require-approval", "edits-only", "auto", "answer-for-me", or "explicit".`,
        };
      }
      if (!isPostureNarrowerOrEqual(parentPosture, parsed)) {
        return {
          ok: false,
          status: 400,
          code: "posture-escalation-rejected",
          error: `Monotonic narrowing violation: parent posture "${parentPosture}" cannot grant "${parsed}" to peer "${peerBotId}" (child ⊆ parent required).`,
        };
      }
      toolPosture = parsed;
    }

    const requireApproval =
      typeof item.requireApproval === "boolean" ? item.requireApproval : undefined;

    peers.push({
      peerBotId,
      allowedVerbs,
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(maxIterations !== undefined ? { maxIterations } : {}),
      ...(toolPosture !== undefined ? { toolPosture } : {}),
      ...(requireApproval !== undefined ? { requireApproval } : {}),
    });
  }

  return {
    ok: true,
    value: {
      pattern: raw.pattern as TeamworkPattern,
      peers,
      ...(maxParallelLegs !== undefined ? { maxParallelLegs } : {}),
    },
  };
}

/** Load a Bot's fleet role, parent posture, and governed `teamConfig`. */
export function getBotTeam(db: FleetTeamDb, botId: string): FleetTeamResult {
  const row = getGatewayAgent(db, botId);
  if (!row) {
    return { ok: false, status: 404, code: "not-found", error: `Autonomic "${botId}" not found.` };
  }
  const config = parseConfigJson(row.config);
  if (!isConfiguredAutonomic(config)) {
    return { ok: false, status: 404, code: "not-found", error: `Agent "${botId}" is not a configured autonomic.` };
  }
  const parentPosture = parseToolPosture(config.toolPosture) ?? "explicit";
  return {
    ok: true,
    botId: row.agent_id,
    role: readStoredBotRole(config),
    parentPosture,
    teamConfig: readStoredBotTeam(config),
  };
}

/** Validate and persist a Bot's fleet `role` and `teamConfig` (enforcing monotonic narrowing). */
export function updateBotTeam(
  db: FleetTeamDb,
  botId: string,
  input: UpdateBotTeamInput,
): FleetTeamResult {
  const row = getGatewayAgent(db, botId);
  if (!row) {
    return { ok: false, status: 404, code: "not-found", error: `Autonomic "${botId}" not found.` };
  }
  const config = parseConfigJson(row.config);
  if (!isConfiguredAutonomic(config)) {
    return { ok: false, status: 404, code: "not-found", error: `Agent "${botId}" is not a configured autonomic.` };
  }

  const parentPosture = parseToolPosture(config.toolPosture) ?? "explicit";
  let nextRole = readStoredBotRole(config);
  if (input.role !== undefined) {
    if (typeof input.role !== "string" || !VALID_ROLES.has(input.role)) {
      return {
        ok: false,
        status: 400,
        code: "invalid-role",
        error: 'Field "role" must be "specialist" or "orchestrator".',
      };
    }
    nextRole = input.role as BotRole;
  }

  let nextTeamConfig = readStoredBotTeam(config);
  if (input.teamConfig !== undefined) {
    const teamRes = validateBotTeamConfig(input.teamConfig, botId, parentPosture);
    if (!teamRes.ok) return teamRes;
    nextTeamConfig = teamRes.value;
  }

  const nextConfig: Record<string, unknown> = {
    ...config,
    role: nextRole,
    ...(nextTeamConfig ? { teamConfig: nextTeamConfig } : {}),
  };
  if (nextTeamConfig === null) {
    delete nextConfig.teamConfig;
  }

  updateGatewayAgent(db, botId, { config: JSON.stringify(nextConfig) });
  syncBotHomeSessionConfig(db, botId);

  return {
    ok: true,
    botId: row.agent_id,
    role: nextRole,
    parentPosture,
    teamConfig: nextTeamConfig,
  };
}

/** List all configured Bots in the Cortex fleet with role, posture, and peer counts. */
export function listFleetBots(db: FleetTeamDb): readonly FleetBotSummary[] {
  const bots: FleetBotSummary[] = [];
  for (const row of getGatewayAgents(db)) {
    const config = parseConfigJson(row.config);
    if (!isConfiguredAutonomic(config)) continue;
    const team = readStoredBotTeam(config);
    bots.push({
      id: row.agent_id,
      name: row.name,
      role: readStoredBotRole(config),
      status: row.status === "paused" ? "paused" : "active",
      toolPosture: parseToolPosture(config.toolPosture) ?? "explicit",
      provider: asOptionalString(config.provider) ?? null,
      model: asOptionalString(config.model) ?? null,
      tierProfile: readStoredTierProfile(config),
      pattern: team?.pattern ?? null,
      peerCount: team?.peers.length ?? 0,
    });
  }
  return bots;
}
