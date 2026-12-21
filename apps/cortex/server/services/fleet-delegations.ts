/**
 * Delegation leg persistence & projection (`cortex_delegation_legs`) for
 * Home Chat `FleetDelegationCard` batches and the unified Inspector's nested
 * Delegation Tree (Issue #470, Slice B-2).
 */
import type { getGatewayAgents } from "../db/queries.js";
import { parseToolPosture, type ToolPosture } from "./tool-posture.js";
import type { DelegationVerb, TeamworkPattern } from "./fleet-team.js";

/** SQLite handle matching `db/queries.ts` (zero new `bun:sqlite` imports). */
export type FleetDelegationDb = Parameters<typeof getGatewayAgents>[0];

/** Delegation leg status projected into Home Chat cards & Inspector Delegation Tree. */
export type DelegationLegStatus =
  | "running"
  | "completed"
  | "budget-stopped"
  | "denied"
  | "failed";

/** Lightweight delegation leg record persisted in `cortex_delegation_legs`. */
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

/** Input accepted by {@link recordDelegationLeg}. */
export interface RecordDelegationLegInput {
  readonly legId: string;
  readonly parentRunId: string;
  readonly parentBotId: string;
  readonly childBotId: string;
  readonly childBotName?: string | null;
  readonly childRunId?: string | null;
  readonly batchId: string;
  readonly pattern?: TeamworkPattern;
  readonly verb?: DelegationVerb;
  readonly model?: string | null;
  readonly tierProfile?: string | null;
  readonly status?: DelegationLegStatus;
  readonly costUsd?: number;
  readonly budgetCapUsd?: number | null;
  readonly tokensUsed?: number;
  readonly toolCount?: number;
  readonly parentPosture?: ToolPosture;
  readonly childPosture?: ToolPosture;
  readonly receiptVerified?: boolean;
  readonly receiptStatus?: string;
  readonly brief?: string | null;
  readonly summary?: string | null;
  readonly startedAt?: number;
  readonly completedAt?: number | null;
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

/** Projection returned by `GET /api/runs/:runId/delegations`. */
export interface RunDelegationsProjection {
  readonly parentRunId: string;
  readonly parentBotId: string | null;
  readonly pattern: TeamworkPattern | null;
  readonly totalCostUsd: number;
  readonly totalTokens: number;
  readonly verifiedCount: number;
  readonly legs: readonly DelegationLegRecord[];
}

const VALID_PATTERNS = new Set<string>(["router", "fanout-synthesis", "maker-checker"]);
const VALID_VERBS = new Set<string>(["ask_bot", "delegate_to_bot", "run_team_fanout"]);
const VALID_LEG_STATUSES = new Set<string>([
  "running",
  "completed",
  "budget-stopped",
  "denied",
  "failed",
]);

interface DelegationLegDbRow {
  readonly leg_id: string;
  readonly parent_run_id: string;
  readonly parent_bot_id: string;
  readonly child_bot_id: string;
  readonly child_bot_name: string | null;
  readonly child_run_id: string | null;
  readonly batch_id: string;
  readonly pattern: string;
  readonly verb: string;
  readonly model: string | null;
  readonly tier_profile: string | null;
  readonly status: string;
  readonly cost_usd: number;
  readonly budget_cap_usd: number | null;
  readonly tokens_used: number;
  readonly tool_count: number;
  readonly parent_posture: string;
  readonly child_posture: string;
  readonly receipt_verified: number;
  readonly receipt_status: string;
  readonly brief: string | null;
  readonly summary: string | null;
  readonly started_at: number;
  readonly completed_at: number | null;
}

function rowToDelegationLeg(row: DelegationLegDbRow): DelegationLegRecord {
  const pattern: TeamworkPattern = VALID_PATTERNS.has(row.pattern)
    ? (row.pattern as TeamworkPattern)
    : "fanout-synthesis";
  const verb: DelegationVerb = VALID_VERBS.has(row.verb)
    ? (row.verb as DelegationVerb)
    : "delegate_to_bot";
  const status: DelegationLegStatus = VALID_LEG_STATUSES.has(row.status)
    ? (row.status as DelegationLegStatus)
    : "completed";
  return {
    legId: row.leg_id,
    parentRunId: row.parent_run_id,
    parentBotId: row.parent_bot_id,
    childBotId: row.child_bot_id,
    childBotName: row.child_bot_name,
    childRunId: row.child_run_id,
    batchId: row.batch_id,
    pattern,
    verb,
    model: row.model,
    tierProfile: row.tier_profile,
    status,
    costUsd: Number.isFinite(row.cost_usd) ? row.cost_usd : 0,
    budgetCapUsd:
      row.budget_cap_usd !== null && Number.isFinite(row.budget_cap_usd) ? row.budget_cap_usd : null,
    tokensUsed: Number.isFinite(row.tokens_used) ? row.tokens_used : 0,
    toolCount: Number.isFinite(row.tool_count) ? row.tool_count : 0,
    parentPosture: parseToolPosture(row.parent_posture) ?? "auto",
    childPosture: parseToolPosture(row.child_posture) ?? "read-only",
    receiptVerified: row.receipt_verified === 1,
    receiptStatus: row.receipt_status || "pending",
    brief: row.brief,
    summary: row.summary,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

/** Upsert a delegation leg record for Home Chat cards and Inspector Delegation Tree. */
export function recordDelegationLeg(db: FleetDelegationDb, input: RecordDelegationLegInput): void {
  const startedAt = input.startedAt ?? Date.now();
  db.prepare(
    `INSERT INTO cortex_delegation_legs (
       leg_id, parent_run_id, parent_bot_id, child_bot_id, child_bot_name, child_run_id,
       batch_id, pattern, verb, model, tier_profile, status, cost_usd, budget_cap_usd,
       tokens_used, tool_count, parent_posture, child_posture, receipt_verified, receipt_status,
       brief, summary, started_at, completed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(leg_id) DO UPDATE SET
       child_run_id = excluded.child_run_id,
       status = excluded.status,
       cost_usd = excluded.cost_usd,
       budget_cap_usd = excluded.budget_cap_usd,
       tokens_used = excluded.tokens_used,
       tool_count = excluded.tool_count,
       receipt_verified = excluded.receipt_verified,
       receipt_status = excluded.receipt_status,
       summary = excluded.summary,
       completed_at = excluded.completed_at`,
  ).run(
    input.legId,
    input.parentRunId,
    input.parentBotId,
    input.childBotId,
    input.childBotName ?? null,
    input.childRunId ?? null,
    input.batchId,
    input.pattern ?? "fanout-synthesis",
    input.verb ?? "delegate_to_bot",
    input.model ?? null,
    input.tierProfile ?? null,
    input.status ?? "running",
    input.costUsd ?? 0,
    input.budgetCapUsd ?? null,
    input.tokensUsed ?? 0,
    input.toolCount ?? 0,
    input.parentPosture ?? "auto",
    input.childPosture ?? "read-only",
    input.receiptVerified ? 1 : 0,
    input.receiptStatus ?? (input.receiptVerified ? "verified" : "pending"),
    input.brief ?? null,
    input.summary ?? null,
    startedAt,
    input.completedAt ?? null,
  );
}

/** Project all delegation legs for a given parent run ID (for `GET /api/runs/:runId/delegations`). */
export function listRunDelegations(db: FleetDelegationDb, parentRunId: string): RunDelegationsProjection {
  const rows = db
    .prepare(
      `SELECT * FROM cortex_delegation_legs
       WHERE parent_run_id = ?
       ORDER BY started_at ASC, leg_id ASC`,
    )
    .all(parentRunId) as DelegationLegDbRow[];

  const legs = rows.map(rowToDelegationLeg);
  let totalCostUsd = 0;
  let totalTokens = 0;
  let verifiedCount = 0;
  for (const leg of legs) {
    totalCostUsd += leg.costUsd;
    totalTokens += leg.tokensUsed;
    if (leg.receiptVerified) verifiedCount += 1;
  }

  return {
    parentRunId,
    parentBotId: legs[0]?.parentBotId ?? null,
    pattern: legs[0]?.pattern ?? null,
    totalCostUsd,
    totalTokens,
    verifiedCount,
    legs,
  };
}

/** Project recent delegation batches for an Orchestrator Bot's Home Chat feed. */
export function listBotDelegationBatches(
  db: FleetDelegationDb,
  parentBotId: string,
  limit = 6,
): readonly FleetDelegationBatch[] {
  const safeLimit = Math.max(1, Math.min(25, Math.floor(limit)));
  const rows = db
    .prepare(
      `SELECT * FROM cortex_delegation_legs
       WHERE parent_bot_id = ?
       ORDER BY started_at DESC, leg_id ASC
       LIMIT ?`,
    )
    .all(parentBotId, safeLimit * 8) as DelegationLegDbRow[];

  const byBatch = new Map<string, DelegationLegRecord[]>();
  for (const row of rows) {
    const leg = rowToDelegationLeg(row);
    const list = byBatch.get(leg.batchId);
    if (list) list.push(leg);
    else byBatch.set(leg.batchId, [leg]);
  }

  const batches: FleetDelegationBatch[] = [];
  for (const [batchId, legsDesc] of byBatch.entries()) {
    const legs = [...legsDesc].sort((a, b) => a.startedAt - b.startedAt);
    let totalCostUsd = 0;
    let totalBudgetCapUsd = 0;
    let hasBudgetCap = false;
    let totalTokens = 0;
    let verifiedCount = 0;
    let earliestStart = legs[0]?.startedAt ?? 0;

    for (const leg of legs) {
      totalCostUsd += leg.costUsd;
      if (leg.budgetCapUsd !== null) {
        totalBudgetCapUsd += leg.budgetCapUsd;
        hasBudgetCap = true;
      }
      totalTokens += leg.tokensUsed;
      if (leg.receiptVerified) verifiedCount += 1;
      if (leg.startedAt < earliestStart) earliestStart = leg.startedAt;
    }

    const first = legs[0];
    if (!first) continue;
    batches.push({
      batchId,
      parentRunId: first.parentRunId,
      parentBotId: first.parentBotId,
      pattern: first.pattern,
      startedAt: earliestStart,
      totalCostUsd,
      totalBudgetCapUsd: hasBudgetCap ? totalBudgetCapUsd : null,
      totalTokens,
      verifiedCount,
      legs,
    });
  }

  batches.sort((a, b) => b.startedAt - a.startedAt);
  return batches.slice(0, safeLimit);
}
