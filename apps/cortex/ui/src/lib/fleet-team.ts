/**
 * Pure helpers, monotonic posture narrowing guards, teamwork pattern presets,
 * budget meter formatters, and HTTP client for Fleet Teamwork & Orchestrator
 * Routing (Issue #470, Slice B-2).
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import type { InboxBadgeTone } from "./bot-inbox.js";
import type { ToolPosture } from "./tool-posture.js";

/** Supported fleet roles aligned with the backend contract. */
export type BotRole = "specialist" | "orchestrator";

/** Built-in governed teamwork presets. */
export type TeamworkPattern = "router" | "fanout-synthesis" | "maker-checker";

/** Governed delegation verbs an Orchestrator can grant to a peer. */
export type DelegationVerb = "ask_bot" | "delegate_to_bot" | "run_team_fanout";

/** Per-peer delegation contract stored inside `BotTeamConfig.peers`. */
export interface PeerDelegationContract {
  readonly peerBotId: string;
  readonly allowedVerbs: readonly DelegationVerb[];
  readonly maxCostUsd?: number;
  readonly maxTokens?: number;
  readonly maxIterations?: number;
  readonly toolPosture?: ToolPosture;
  readonly requireApproval?: boolean;
}

/** Governed fleet team configuration persisted on a Bot. */
export interface BotTeamConfig {
  readonly pattern: TeamworkPattern;
  readonly peers: readonly PeerDelegationContract[];
  readonly maxParallelLegs?: number;
}

/** Delegation leg status projected into Home Chat cards & Inspector Delegation Tree. */
export type DelegationLegStatus =
  | "running"
  | "completed"
  | "budget-stopped"
  | "denied"
  | "failed";

/** Delegation leg record returned by `/api/runs/:runId/delegations` and `/home-chat`. */
export interface DelegationLegRecord {
  readonly legId: string;
  readonly parentRunId: string;
  readonly parentBotId: string;
  readonly childBotId: string;
  readonly childBotName: string | null;
  readonly childRunId: string | null;
  readonly batchId: string;
  readonly pattern: TeamworkPattern;
  readonly verb: DelegationVerb;
  readonly model: string | null;
  readonly tierProfile: string | null;
  readonly status: DelegationLegStatus;
  readonly costUsd: number;
  readonly budgetCapUsd: number | null;
  readonly tokensUsed: number;
  readonly toolCount: number;
  readonly parentPosture: ToolPosture;
  readonly childPosture: ToolPosture;
  readonly receiptVerified: boolean;
  readonly receiptStatus: string;
  readonly brief: string | null;
  readonly summary: string | null;
  readonly startedAt: number;
  readonly completedAt: number | null;
}

/** Aggregated delegation batch surfaced in Home Chat (`FleetDelegationCard`). */
export interface FleetDelegationBatch {
  readonly batchId: string;
  readonly parentRunId: string;
  readonly parentBotId: string;
  readonly pattern: TeamworkPattern;
  readonly startedAt: number;
  readonly totalCostUsd: number;
  readonly totalBudgetCapUsd: number | null;
  readonly totalTokens: number;
  readonly verifiedCount: number;
  readonly legs: readonly DelegationLegRecord[];
}

/** Response from `GET /api/autonomics/:id/team` and `PATCH /api/autonomics/:id/team`. */
export interface BotTeamPayload {
  readonly botId: string;
  readonly role: BotRole;
  readonly parentPosture: ToolPosture;
  readonly teamConfig: BotTeamConfig | null;
}

/** Response from `GET /api/runs/:runId/delegations`. */
export interface RunDelegationsProjection {
  readonly parentRunId: string;
  readonly parentBotId: string | null;
  readonly pattern: TeamworkPattern | null;
  readonly totalCostUsd: number;
  readonly totalTokens: number;
  readonly verifiedCount: number;
  readonly legs: readonly DelegationLegRecord[];
}

export type FleetTeamApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly code?: string };

/** Metadata for the 3 built-in governed teamwork patterns. */
export interface TeamworkPatternMeta {
  readonly id: TeamworkPattern;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly defaultVerbs: readonly DelegationVerb[];
}

export const TEAMWORK_PATTERNS: readonly TeamworkPatternMeta[] = [
  {
    id: "router",
    label: "Router / Dispatcher",
    shortLabel: "Router",
    description: "Triage incoming work and route each request to the best specialist Bot.",
    defaultVerbs: ["ask_bot", "delegate_to_bot"],
  },
  {
    id: "fanout-synthesis",
    label: "Parallel Fan-Out → Synthesis",
    shortLabel: "Fan-Out → Synthesis",
    description: "Run specialist Bots concurrently on independent slices, verify child Receipts, and synthesize one answer.",
    defaultVerbs: ["ask_bot", "delegate_to_bot", "run_team_fanout"],
  },
  {
    id: "maker-checker",
    label: "Maker → Checker",
    shortLabel: "Maker → Checker",
    description: "One specialist executes the work while a second specialist audits against Exit Gate criteria.",
    defaultVerbs: ["delegate_to_bot", "ask_bot"],
  },
] as const;

export interface DelegationVerbMeta {
  readonly id: DelegationVerb;
  readonly label: string;
  readonly description: string;
}

export const DELEGATION_VERBS: readonly DelegationVerbMeta[] = [
  {
    id: "ask_bot",
    label: "ask_bot",
    description: "Read-only question & answer with a peer Bot",
  },
  {
    id: "delegate_to_bot",
    label: "delegate_to_bot",
    description: "Governed task execution with carved-out budget and Receipt",
  },
  {
    id: "run_team_fanout",
    label: "run_team_fanout",
    description: "Parallel multi-peer slice dispatch with synthesis",
  },
] as const;

export const MAX_PARALLEL_LEG_OPTIONS = [
  { value: "1", label: "1 leg (sequential)" },
  { value: "2", label: "2 parallel legs" },
  { value: "3", label: "3 parallel legs" },
  { value: "4", label: "4 parallel legs" },
  { value: "6", label: "6 parallel legs" },
  { value: "8", label: "8 parallel legs" },
] as const;

const POSTURE_RANK: Readonly<Record<ToolPosture, number>> = {
  "read-only": 0,
  "require-approval": 1,
  "edits-only": 2,
  explicit: 2,
  auto: 3,
  "answer-for-me": 4,
};

const ALL_POSTURES: readonly ToolPosture[] = [
  "read-only",
  "require-approval",
  "edits-only",
  "explicit",
  "auto",
  "answer-for-me",
];

/** Monotonic narrowing check (`child ⊆ parent`). */
export function isPostureNarrowerOrEqual(parent: ToolPosture, child: ToolPosture): boolean {
  return POSTURE_RANK[child] <= POSTURE_RANK[parent];
}

/** Return the child postures permitted under `parentPosture`. */
export function allowedChildPostures(parentPosture: ToolPosture): readonly ToolPosture[] {
  return ALL_POSTURES.filter((p) => isPostureNarrowerOrEqual(parentPosture, p));
}

/** Human-readable posture label for compact chips. */
export function shortPostureLabel(posture: ToolPosture): string {
  switch (posture) {
    case "read-only":
      return "Read-only";
    case "require-approval":
      return "Ask";
    case "edits-only":
      return "Edits";
    case "auto":
      return "Auto";
    case "answer-for-me":
      return "Judge";
    case "explicit":
      return "Explicit";
  }
}

/** Visual guard badge text describing `child ⊆ parent` narrowing state. */
export function narrowingBadgeLabel(parent: ToolPosture, child: ToolPosture): string {
  if (!isPostureNarrowerOrEqual(parent, child)) {
    return `Blocked: ${child} ⊄ ${parent}`;
  }
  return `${child} ⊆ ${parent}`;
}

/** Human-readable pattern title for cards and Inspector headers. */
export function teamworkPatternLabel(pattern: TeamworkPattern | null | undefined): string {
  const hit = TEAMWORK_PATTERNS.find((p) => p.id === pattern);
  return hit ? hit.label : "Governed delegation";
}

/** Validate a Team & Routing draft before saving via `PATCH /api/autonomics/:id/team`. */
export function validateTeamDraft(draft: {
  readonly role: BotRole;
  readonly parentPosture: ToolPosture;
  readonly pattern: TeamworkPattern;
  readonly maxParallelLegs: number;
  readonly peers: readonly PeerDelegationContract[];
}): string | null {
  if (draft.role === "specialist") return null;
  if (!Number.isInteger(draft.maxParallelLegs) || draft.maxParallelLegs < 1 || draft.maxParallelLegs > 8) {
    return "Max parallel legs must be between 1 and 8.";
  }
  for (const peer of draft.peers) {
    if (peer.allowedVerbs.length === 0) {
      return `Peer "${peer.peerBotId}" needs at least one allowed verb.`;
    }
    if (peer.maxCostUsd !== undefined && (!Number.isFinite(peer.maxCostUsd) || peer.maxCostUsd <= 0)) {
      return `Peer "${peer.peerBotId}" budget cap must be greater than $0.`;
    }
    const effectivePosture = peer.toolPosture ?? draft.parentPosture;
    if (!isPostureNarrowerOrEqual(draft.parentPosture, effectivePosture)) {
      return `Cannot grant "${effectivePosture}" posture to "${peer.peerBotId}" when parent is "${draft.parentPosture}" (child ⊆ parent required).`;
    }
  }
  return null;
}

function formatUsd(amount: number): string {
  const safe = Number.isFinite(amount) && amount > 0 ? amount : 0;
  if (safe === 0) return "$0.00";
  if (safe < 0.01) return `$${safe.toFixed(4)}`;
  return `$${safe.toFixed(2)}`;
}

/** Format a carved-out budget meter like `$0.02 / $0.10`. */
export function formatBudgetMeter(costUsd: number, budgetCapUsd: number | null): string {
  if (budgetCapUsd === null || !Number.isFinite(budgetCapUsd) || budgetCapUsd <= 0) {
    return formatUsd(costUsd);
  }
  return `${formatUsd(costUsd)} / ${formatUsd(budgetCapUsd)}`;
}

/** Percentage [0, 100] of carved-out budget consumed by a delegation leg. */
export function budgetUsagePct(costUsd: number, budgetCapUsd: number | null): number {
  if (budgetCapUsd === null || !Number.isFinite(budgetCapUsd) || budgetCapUsd <= 0) return 0;
  const safeCost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
  return Math.min(100, Math.max(0, Math.round((safeCost / budgetCapUsd) * 100)));
}

/** Semantic Badge tone for a delegation leg status. */
export function legStatusTone(status: DelegationLegStatus): InboxBadgeTone {
  if (status === "completed") return "ok";
  if (status === "running") return "accent";
  if (status === "budget-stopped") return "warn";
  if (status === "denied" || status === "failed") return "bad";
  return "neutral";
}

/** Human-readable status label for a delegation leg. */
export function legStatusLabel(status: DelegationLegStatus): string {
  if (status === "completed") return "Completed";
  if (status === "running") return "Running";
  if (status === "budget-stopped") return "Budget stopped";
  if (status === "denied") return "Denied";
  if (status === "failed") return "Failed";
  return status;
}

// ─── HTTP Client ───

type ApiFetcher = (input: string, init?: RequestInit) => Promise<Response>;

async function parseApiError(res: Response): Promise<{ error: string; code?: string }> {
  try {
    const body = (await res.json()) as { error?: unknown; code?: unknown };
    const error = typeof body.error === "string" && body.error.trim() ? body.error : `Request failed (${res.status})`;
    return typeof body.code === "string" ? { error, code: body.code } : { error };
  } catch {
    return { error: `Request failed (${res.status})` };
  }
}

export async function fetchBotTeam(
  botId: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<FleetTeamApiResult<BotTeamPayload>> {
  try {
    const res = await fetcher(`${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/team`, {
      method: "GET",
    });
    if (!res.ok) {
      const err = await parseApiError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as BotTeamPayload;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function updateBotTeamApi(
  botId: string,
  payload: { readonly role: BotRole; readonly teamConfig: BotTeamConfig | null },
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<FleetTeamApiResult<BotTeamPayload>> {
  try {
    const res = await fetcher(`${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/team`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await parseApiError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as BotTeamPayload;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function fetchRunDelegations(
  runId: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<FleetTeamApiResult<RunDelegationsProjection>> {
  try {
    const res = await fetcher(`${baseUrl}/api/runs/${encodeURIComponent(runId)}/delegations`, {
      method: "GET",
    });
    if (!res.ok) {
      const err = await parseApiError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as RunDelegationsProjection;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Pattern selector accepted by `POST /api/autonomics/:id/delegate-plan`. */
export type DelegationPlanPatternInput = "parallel" | "sequential" | TeamworkPattern;

/** Payload sent to `POST /api/autonomics/:id/delegate-plan`. */
export interface RunDelegationPlanPayload {
  readonly task: string;
  readonly pattern?: DelegationPlanPatternInput;
  readonly peerAssignments?: readonly {
    readonly peerBotId: string;
    readonly objective?: string;
    readonly verb?: DelegationVerb;
    readonly maxCostUsd?: number;
    readonly toolPosture?: ToolPosture;
  }[];
  readonly parentRunId?: string;
}

/** Response returned by `POST /api/autonomics/:id/delegate-plan`. */
export interface RunDelegationPlanResponse {
  readonly batchId: string;
  readonly parentRunId: string;
  readonly parentBotId: string;
  readonly pattern: TeamworkPattern;
  readonly status: "completed" | "partial" | "failed";
  readonly synthesizedSummary: string;
  readonly totals: {
    readonly parentTokensUsed: number;
    readonly childrenTokensUsed: number;
    readonly totalTokensUsed: number;
    readonly parentCostUsd: number;
    readonly childrenCostUsd: number;
    readonly totalCostUsd: number;
  };
  readonly legs: readonly DelegationLegRecord[];
}

/** Convert a {@link RunDelegationPlanResponse} into a {@link FleetDelegationBatch} for `FleetDelegationCard`. */
export function delegationPlanResponseToBatch(res: RunDelegationPlanResponse): FleetDelegationBatch {
  const startedAt = res.legs.reduce(
    (min, leg) => (leg.startedAt < min ? leg.startedAt : min),
    res.legs[0]?.startedAt ?? Date.now(),
  );
  let totalBudgetCapUsd = 0;
  let hasCap = false;
  for (const leg of res.legs) {
    if (leg.budgetCapUsd !== null) {
      totalBudgetCapUsd += leg.budgetCapUsd;
      hasCap = true;
    }
  }
  return {
    batchId: res.batchId,
    parentRunId: res.parentRunId,
    parentBotId: res.parentBotId,
    pattern: res.pattern,
    startedAt,
    totalCostUsd: res.totals.totalCostUsd,
    totalBudgetCapUsd: hasCap ? totalBudgetCapUsd : null,
    totalTokens: res.totals.totalTokensUsed,
    verifiedCount: res.legs.filter((l) => l.receiptVerified).length,
    legs: res.legs,
  };
}

/** Execute a governed delegation plan via `POST /api/autonomics/:id/delegate-plan`. */
export async function runDelegationPlanApi(
  botId: string,
  payload: RunDelegationPlanPayload,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<FleetTeamApiResult<RunDelegationPlanResponse>> {
  try {
    const res = await fetcher(
      `${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/delegate-plan`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      const err = await parseApiError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as RunDelegationPlanResponse;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}
