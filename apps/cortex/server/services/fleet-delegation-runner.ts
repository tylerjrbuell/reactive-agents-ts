/**
 * Live Governed Orchestrator -> Peer Bot Execution Runner (Item 185).
 *
 * Single canonical execution spine backing both:
 * - `POST /api/autonomics/:id/delegate-plan` (UI `Team & Routing` tab)
 * - `delegate_plan` Chat parity tool (`services/fleet-team-chat-tools.ts`)
 *
 * Delegates plan orchestration, budget carving, monotonic `child ⊆ parent`
 * policy narrowing, and C5 `RunAssessment` / `TrustReceipt` verification to
 * `@reactive-agents/runtime`'s {@link executeGovernedDelegationPlan}.
 */
import { randomUUID } from "node:crypto";
import { Cause, Effect, Exit, Option } from "effect";
import {
  executeGovernedDelegationPlan,
  type DelegationBudget,
  type DelegationToolPolicy,
  type FleetDelegationLegInput,
  type FleetDelegationPlanResult,
  type FleetDelegationTotals,
  type FleetLegExecutor,
  type FleetPeerContract,
  type FleetTeamConfig,
} from "@reactive-agents/runtime";
import { getGatewayAgent } from "../db/queries.js";
import { asOptionalString, isRecord } from "./autonomics-config.js";
import { readStoredTierProfile } from "./autonomics-policy.js";
import {
  listRunDelegations,
  recordDelegationLeg,
  type DelegationLegRecord,
  type DelegationLegStatus,
} from "./fleet-delegations.js";
import {
  getBotTeam,
  type DelegationVerb,
  type FleetTeamDb,
  type PeerDelegationContract,
  type TeamworkPattern,
} from "./fleet-team.js";
import {
  createLivePeerBotExecutor,
  narrowPosture,
  postureFromDelegationPolicy,
} from "./fleet-peer-executor.js";
import { emitResourceChanged } from "./resource-events.js";
import type { RunEventSink } from "./structured-output-event.js";
import { parseToolPosture, type ToolPosture } from "./tool-posture.js";
export { createLivePeerBotExecutor } from "./fleet-peer-executor.js";

/**
 * Pattern selector accepted by `POST /api/autonomics/:id/delegate-plan` and `delegate_plan`.
 *
 * `"parallel"` and `"sequential"` are request shorthands, not runtime patterns: `normalizeDelegationPattern`
 * maps `"parallel"` to `"fanout-synthesis"` and `"sequential"` to `"router"`. The stored team config, the
 * recorded legs and the response `pattern` always carry the normalized runtime name, so a request for
 * `"sequential"` reads back as `"router"`.
 */
export type DelegationPlanPatternInput = "parallel" | "sequential" | TeamworkPattern;

/** Per-peer leg override passed to {@link runGovernedDelegationPlan}. */
export interface PeerLegAssignmentInput {
  readonly peerBotId: string;
  readonly objective?: string;
  readonly verb?: DelegationVerb;
  readonly maxCostUsd?: number;
  readonly maxTokens?: number;
  readonly maxIterations?: number;
  readonly toolPosture?: ToolPosture;
}

/** Input accepted by {@link runGovernedDelegationPlan} and `POST /api/autonomics/:id/delegate-plan`. */
export interface RunDelegationPlanInput {
  readonly task: string;
  readonly pattern?: DelegationPlanPatternInput | undefined;
  readonly peerAssignments?: readonly PeerLegAssignmentInput[] | undefined;
  readonly parentRunId?: string | undefined;
  readonly parentBudget?: DelegationBudget | undefined;
  readonly maxParallelLegs?: number | undefined;
  /** Optional custom leg executor (used by unit tests or custom runners). */
  readonly executeLeg?: FleetLegExecutor | undefined;
  /** Optional ingest sink so live peer runs also store `RunReceiptRecorded` events. */
  readonly ingest?: RunEventSink | undefined;
}

/** Successful result returned by {@link runGovernedDelegationPlan}. */
export interface RunDelegationPlanSuccess {
  readonly ok: true;
  readonly batchId: string;
  readonly parentRunId: string;
  readonly parentBotId: string;
  readonly pattern: TeamworkPattern;
  readonly status: FleetDelegationPlanResult["status"];
  readonly synthesizedSummary: string;
  readonly totals: FleetDelegationTotals;
  readonly remainingParentBudget: DelegationBudget;
  readonly legs: readonly DelegationLegRecord[];
}

/** Structured error returned by {@link runGovernedDelegationPlan}. */
export interface RunDelegationPlanError {
  readonly ok: false;
  readonly status: 400 | 404 | 409 | 500;
  readonly code: string;
  readonly error: string;
}

export type RunDelegationPlanResult = RunDelegationPlanSuccess | RunDelegationPlanError;

const DEFAULT_PARENT_BUDGET: DelegationBudget = {
  maxCostUsd: 1.0,
  maxTokens: 200_000,
  maxIterations: 30,
};

const VALID_VERBS = new Set<string>(["ask_bot", "delegate_to_bot", "run_team_fanout"]);

/**
 * Translate a Cortex `ToolPosture` into a runtime {@link DelegationToolPolicy} so
 * `executeGovernedDelegationPlan`'s `checkPolicyEscalation` / `narrowDelegationPolicy` enforces
 * monotonic narrowing. Every canonical posture rides in `policy.posture` (the runtime narrows it with
 * `narrowApprovalPosture`), so `require-approval`, `edits-only` and `answer-for-me` survive the round
 * trip instead of collapsing to a coarser posture. The egress flags stay a coarse ceiling (network,
 * file write, shell); the posture gate decides which writes need approval. The legacy `explicit`
 * posture has no policy field: it is a policy with no `posture` (read back as `explicit`).
 */
export function toolPostureToDelegationPolicy(posture: ToolPosture): DelegationToolPolicy {
  if (posture === "read-only") {
    return {
      access: "read-only",
      posture,
      egress: {
        allowNetwork: false,
        allowFileWrite: false,
        allowShell: false,
      },
    };
  }
  if (posture === "explicit" || posture === "require-approval" || posture === "edits-only") {
    return {
      access: "inherit",
      ...(posture === "explicit" ? {} : { posture }),
      egress: {
        allowNetwork: true,
        allowFileWrite: false,
        allowShell: false,
      },
    };
  }
  return {
    access: "inherit",
    posture,
    egress: {
      allowNetwork: true,
      allowFileWrite: true,
      allowShell: true,
    },
  };
}

/**
 * Normalize user/API pattern shorthand to a runtime {@link TeamworkPattern}:
 * `parallel` -> `fanout-synthesis`, `sequential` -> `router` (so `sequential` is reported back as `router`),
 * and the runtime names pass through. Empty input returns `fallback`; an unknown name returns `null`.
 */
export function normalizeDelegationPattern(
  raw: string | undefined,
  fallback: TeamworkPattern,
): TeamworkPattern | null {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "parallel" || v === "fanout-synthesis") return "fanout-synthesis";
  if (v === "sequential" || v === "router") return "router";
  if (v === "maker-checker") return "maker-checker";
  return null;
}

function parseConfigJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function resolveDefaultVerb(contract: PeerDelegationContract, pattern: TeamworkPattern): DelegationVerb {
  if (pattern === "fanout-synthesis" && contract.allowedVerbs.includes("run_team_fanout")) {
    return "run_team_fanout";
  }
  if (contract.allowedVerbs.includes("delegate_to_bot")) return "delegate_to_bot";
  return contract.allowedVerbs[0] ?? "ask_bot";
}

function computeParentBudget(
  peers: readonly PeerDelegationContract[],
  override?: DelegationBudget,
): DelegationBudget {
  if (override) return override;
  const summedCost = peers.reduce((sum, p) => sum + (p.maxCostUsd ?? 0.25), 0);
  const summedTokens = peers.reduce((sum, p) => sum + (p.maxTokens ?? 32_000), 0);
  const summedIterations = peers.reduce((sum, p) => sum + (p.maxIterations ?? 8), 0);
  return {
    maxCostUsd: Math.max(DEFAULT_PARENT_BUDGET.maxCostUsd ?? 1.0, Math.round((summedCost + 0.25) * 1e6) / 1e6),
    maxTokens: Math.max(DEFAULT_PARENT_BUDGET.maxTokens ?? 200_000, summedTokens + 16_000),
    maxIterations: Math.max(DEFAULT_PARENT_BUDGET.maxIterations ?? 30, summedIterations + 4),
  };
}

function toRuntimePeerContract(
  peer: PeerDelegationContract,
  parentPosture: ToolPosture,
): FleetPeerContract {
  const effectivePosture = narrowPosture(parentPosture, peer.toolPosture ?? parentPosture);
  const policy = toolPostureToDelegationPolicy(effectivePosture);
  return {
    peerBotId: peer.peerBotId,
    allowedVerbs: [...peer.allowedVerbs],
    ...(peer.maxCostUsd !== undefined ? { maxCostUsd: peer.maxCostUsd } : {}),
    ...(peer.maxTokens !== undefined ? { maxTokens: peer.maxTokens } : {}),
    ...(peer.maxIterations !== undefined ? { maxIterations: peer.maxIterations } : {}),
    toolPolicy: policy,
    ...(policy.egress !== undefined ? { egressPolicy: policy.egress } : {}),
    ...(peer.requireApproval !== undefined ? { requireApproval: peer.requireApproval } : {}),
  };
}

function mapLegStatus(status: string): DelegationLegStatus {
  if (status === "completed") return "completed";
  if (status === "partial") return "completed";
  if (status === "aborted") return "budget-stopped";
  return "failed";
}

/**
 * Execute a governed multi-leg Orchestrator -> Peer Bot delegation plan via
 * `@reactive-agents/runtime`'s {@link executeGovernedDelegationPlan}.
 *
 * Persists leg records + child receipt verification into `cortex_delegation_legs`
 * and emits `cortex.resource.changed` updates for live UI synchronization.
 */
export async function runGovernedDelegationPlan(
  db: FleetTeamDb,
  parentBotId: string,
  input: RunDelegationPlanInput,
): Promise<RunDelegationPlanResult> {
  const task = asOptionalString(input.task);
  if (!task) {
    return {
      ok: false,
      status: 400,
      code: "invalid-task",
      error: 'Field "task" must be a non-empty string.',
    };
  }

  const teamRes = getBotTeam(db, parentBotId);
  if (!teamRes.ok) return teamRes;

  if (teamRes.role !== "orchestrator") {
    return {
      ok: false,
      status: 400,
      code: "not-orchestrator",
      error: `Bot "${parentBotId}" has role "${teamRes.role}". Promote it to "orchestrator" before running delegation plans.`,
    };
  }

  const storedTeam = teamRes.teamConfig;
  if (!storedTeam || storedTeam.peers.length === 0) {
    return {
      ok: false,
      status: 400,
      code: "no-peers-configured",
      error: `Orchestrator "${parentBotId}" has no configured peer Bots in teamConfig.peers.`,
    };
  }

  const pattern = normalizeDelegationPattern(input.pattern, storedTeam.pattern);
  if (!pattern) {
    return {
      ok: false,
      status: 400,
      code: "invalid-pattern",
      error: 'Field "pattern" must be "parallel", "sequential", "router", "fanout-synthesis", or "maker-checker".',
    };
  }

  const peersById = new Map<string, PeerDelegationContract>(
    storedTeam.peers.map((peer) => [peer.peerBotId, peer]),
  );

  const rawAssignments: readonly PeerLegAssignmentInput[] =
    input.peerAssignments && input.peerAssignments.length > 0
      ? input.peerAssignments
      : storedTeam.peers.map((peer) => ({
          peerBotId: peer.peerBotId,
          objective: task,
          verb: resolveDefaultVerb(peer, pattern),
        }));

  const parentPosture = teamRes.parentPosture;
  const parentPolicy = toolPostureToDelegationPolicy(parentPosture);
  const parentRunId = asOptionalString(input.parentRunId) ?? `run-del-${randomUUID().slice(0, 8)}`;
  const batchId = `batch-${randomUUID().slice(0, 8)}`;
  const startedAt = Date.now();
  const parentBudget = computeParentBudget(storedTeam.peers, input.parentBudget);

  interface PlannedLegMeta {
    readonly legInput: FleetDelegationLegInput;
    readonly peerName: string | null;
    readonly model: string | null;
    readonly tierProfile: string | null;
    readonly childPosture: ToolPosture;
    readonly budgetCapUsd: number | null;
  }

  const plannedLegs: PlannedLegMeta[] = [];
  const legCount = Math.max(1, rawAssignments.length);

  for (let i = 0; i < rawAssignments.length; i++) {
    const assignment = rawAssignments[i]!;
    const peerBotId = asOptionalString(assignment.peerBotId);
    if (!peerBotId) {
      return {
        ok: false,
        status: 400,
        code: "invalid-peer-id",
        error: `Assignment #${i + 1} requires a non-empty "peerBotId".`,
      };
    }

    const contract = peersById.get(peerBotId);
    if (!contract) {
      return {
        ok: false,
        status: 400,
        code: "peer-not-authorized",
        error: `Peer bot "${peerBotId}" is not authorized in "${parentBotId}" teamConfig.peers.`,
      };
    }

    const requestedPosture = assignment.toolPosture !== undefined ? parseToolPosture(assignment.toolPosture) : undefined;
    if (assignment.toolPosture !== undefined && !requestedPosture) {
      return {
        ok: false,
        status: 400,
        code: "invalid-peer-posture",
        error: `Peer "${peerBotId}" toolPosture must be one of "read-only", "require-approval", "edits-only", "auto", "answer-for-me", or "explicit".`,
      };
    }

    const childPosture: ToolPosture = requestedPosture ?? contract.toolPosture ?? parentPosture;
    if (narrowPosture(parentPosture, childPosture) !== childPosture) {
      return {
        ok: false,
        status: 400,
        code: "posture-escalation-rejected",
        error: `Monotonic narrowing violation: parent posture "${parentPosture}" cannot grant "${childPosture}" to peer "${peerBotId}" (child ⊆ parent required).`,
      };
    }

    const verb: DelegationVerb =
      assignment.verb && VALID_VERBS.has(assignment.verb)
        ? assignment.verb
        : resolveDefaultVerb(contract, pattern);
    const objective = asOptionalString(assignment.objective) ?? task;
    const delegationId = `leg-${batchId.slice(-6)}-${i + 1}`;

    const peerRow = getGatewayAgent(db, peerBotId);
    const peerCfg = peerRow ? parseConfigJson(peerRow.config) : {};
    const defaultSliceCost =
      parentBudget.maxCostUsd !== undefined
        ? Math.max(0.01, Math.floor((parentBudget.maxCostUsd / legCount) * 1e6) / 1e6)
        : undefined;
    const defaultSliceTokens =
      parentBudget.maxTokens !== undefined
        ? Math.max(1000, Math.floor(parentBudget.maxTokens / legCount))
        : undefined;
    const defaultSliceIterations =
      parentBudget.maxIterations !== undefined
        ? Math.max(1, Math.floor(parentBudget.maxIterations / legCount))
        : undefined;

    const effCost = assignment.maxCostUsd ?? contract.maxCostUsd ?? defaultSliceCost;
    const effTokens = assignment.maxTokens ?? contract.maxTokens ?? defaultSliceTokens;
    const effIterations = assignment.maxIterations ?? contract.maxIterations ?? defaultSliceIterations;
    const requestedBudget: DelegationBudget = {
      ...(effCost !== undefined ? { maxCostUsd: effCost } : {}),
      ...(effTokens !== undefined ? { maxTokens: effTokens } : {}),
      ...(effIterations !== undefined ? { maxIterations: effIterations } : {}),
    };
    const hasRequestedBudget = Object.keys(requestedBudget).length > 0;

    plannedLegs.push({
      legInput: {
        delegationId,
        peerBotId,
        verb,
        objective,
        ...(hasRequestedBudget ? { requestedBudget } : {}),
        requestedPolicy: toolPostureToDelegationPolicy(childPosture),
        issuedAt: new Date(startedAt).toISOString(),
      },
      peerName: peerRow?.name ?? null,
      model: asOptionalString(peerCfg.model) ?? null,
      tierProfile: readStoredTierProfile(peerCfg),
      childPosture,
      budgetCapUsd: effCost ?? null,
    });
  }

  const maxParallelLegs =
    typeof input.maxParallelLegs === "number" &&
    Number.isInteger(input.maxParallelLegs) &&
    input.maxParallelLegs >= 1 &&
    input.maxParallelLegs <= 8
      ? input.maxParallelLegs
      : storedTeam.maxParallelLegs;

  const runtimeTeamConfig: FleetTeamConfig = {
    pattern,
    peers: storedTeam.peers.map((peer) => toRuntimePeerContract(peer, parentPosture)),
    ...(maxParallelLegs !== undefined ? { maxParallelLegs } : {}),
  };

  // Persist initial running state so Inspector & Home Chat reflect live execution immediately.
  for (const meta of plannedLegs) {
    recordDelegationLeg(db, {
      legId: meta.legInput.delegationId,
      parentRunId,
      parentBotId,
      childBotId: meta.legInput.peerBotId,
      childBotName: meta.peerName,
      batchId,
      pattern,
      verb: meta.legInput.verb,
      model: meta.model,
      tierProfile: meta.tierProfile,
      status: "running",
      costUsd: 0,
      budgetCapUsd: meta.budgetCapUsd,
      tokensUsed: 0,
      toolCount: 0,
      parentPosture,
      childPosture: meta.childPosture,
      receiptVerified: false,
      receiptStatus: "pending",
      brief: meta.legInput.objective,
      summary: null,
      startedAt,
      completedAt: null,
    });
  }
  emitResourceChanged("autonomics", "update", parentBotId);
  emitResourceChanged("runs", "update", parentRunId);

  const executor = input.executeLeg ?? createLivePeerBotExecutor(db, input.ingest, parentPosture);

  const exit = await Effect.runPromiseExit(
    executeGovernedDelegationPlan({
      parentTaskId: parentRunId,
      parentBudget,
      parentPolicy,
      teamConfig: runtimeTeamConfig,
      legs: plannedLegs.map((m) => m.legInput),
      executeLeg: executor,
    }),
  );

  const metaByLegId = new Map(plannedLegs.map((m) => [m.legInput.delegationId, m]));

  if (Exit.isFailure(exit)) {
    const failureOpt = Cause.failureOption(exit.cause);
    const err = Option.isSome(failureOpt) ? failureOpt.value : null;
    const code = err?.code ?? "execution-failed";
    const message = err?.message ?? Cause.pretty(exit.cause);
    const failedStatus: DelegationLegStatus =
      code === "privilege-escalation" || code === "checker-rejected"
        ? "denied"
        : code === "budget-denied"
          ? "budget-stopped"
          : "failed";
    const completedAt = Date.now();

    for (const meta of plannedLegs) {
      recordDelegationLeg(db, {
        legId: meta.legInput.delegationId,
        parentRunId,
        parentBotId,
        childBotId: meta.legInput.peerBotId,
        childBotName: meta.peerName,
        batchId,
        pattern,
        verb: meta.legInput.verb,
        model: meta.model,
        tierProfile: meta.tierProfile,
        status: failedStatus,
        costUsd: 0,
        budgetCapUsd: meta.budgetCapUsd,
        tokensUsed: 0,
        toolCount: 0,
        parentPosture,
        childPosture: meta.childPosture,
        receiptVerified: false,
        receiptStatus: code,
        brief: meta.legInput.objective,
        summary: message,
        startedAt,
        completedAt,
      });
    }
    emitResourceChanged("autonomics", "update", parentBotId);
    emitResourceChanged("runs", "update", parentRunId);

    const httpStatus: 400 | 409 | 500 =
      code === "invalid-plan" || code === "privilege-escalation" || code === "budget-denied"
        ? 400
        : code === "receipt-verification-failed" || code === "checker-rejected"
          ? 409
          : 500;
    return {
      ok: false,
      status: httpStatus,
      code,
      error: message,
    };
  }

  const planResult = exit.value;
  const completedAt = Date.now();

  for (const leg of planResult.legs) {
    const meta = metaByLegId.get(leg.delegationId);
    const verified = leg.verification?.verified === true;
    const receiptStatus =
      leg.verification?.receiptVerdict ??
      (verified ? "verified" : leg.error ? "failed" : "unverified");
    const toolCount = leg.verification?.assessment?.toolCalls.total ?? 0;

    recordDelegationLeg(db, {
      legId: leg.delegationId,
      parentRunId,
      parentBotId,
      childBotId: leg.peerBotId,
      childBotName: meta?.peerName ?? null,
      childRunId: leg.report?.childRunId ?? null,
      batchId,
      pattern: planResult.pattern,
      verb: leg.verb,
      model: meta?.model ?? null,
      tierProfile: meta?.tierProfile ?? null,
      status: mapLegStatus(leg.status),
      costUsd: leg.costUsd,
      budgetCapUsd: leg.brief.budget.maxCostUsd ?? meta?.budgetCapUsd ?? null,
      tokensUsed: leg.tokensUsed,
      toolCount,
      parentPosture,
      childPosture: meta?.childPosture ?? postureFromDelegationPolicy(leg.brief.policy, parentPosture),
      receiptVerified: verified,
      receiptStatus,
      brief: leg.brief.objective,
      summary: leg.report?.summary ?? leg.error ?? null,
      startedAt,
      completedAt,
    });
  }

  emitResourceChanged("autonomics", "update", parentBotId);
  emitResourceChanged("runs", "update", parentRunId);

  const projected = listRunDelegations(db, parentRunId);
  return {
    ok: true,
    batchId,
    parentRunId,
    parentBotId,
    pattern: planResult.pattern,
    status: planResult.status,
    synthesizedSummary: planResult.synthesizedSummary,
    totals: planResult.totals,
    remainingParentBudget: planResult.remainingParentBudget,
    legs: projected.legs,
  };
}
