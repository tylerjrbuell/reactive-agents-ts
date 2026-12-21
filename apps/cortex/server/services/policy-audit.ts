/**
 * Policy & Audit decision log projection over `cortex_events`.
 *
 * Projects real grant/deny/approval/guardrail decisions recorded for a bot or
 * run without creating a duplicate table or inventing synthetic entries.
 */
import type { getGatewayAgents } from "../db/queries.js";

/** SQLite database handle matching existing `db/queries.ts` functions. */
export type PolicyAuditDb = Parameters<typeof getGatewayAgents>[0];

/** Decision classification for a projected policy/audit row. */
export type PolicyAuditDecision = "allow" | "deny" | "approval";

/** Single projected policy or audit decision entry. */
export interface PolicyAuditEntry {
  readonly id: number;
  readonly ts: number;
  readonly agentId: string;
  readonly runId: string;
  readonly action: string;
  readonly resource: string;
  readonly decision: PolicyAuditDecision;
  readonly reason: string;
  readonly source: string;
}

/** Response shape for `GET /api/autonomics/:id/audit`. */
export interface PolicyAuditProjection {
  readonly entries: readonly PolicyAuditEntry[];
  readonly total: number;
}

interface RawEventRow {
  readonly id: number;
  readonly ts: number;
  readonly agent_id: string;
  readonly run_id: string;
  readonly type: string;
  readonly payload: string;
}

const AUDIT_EVENT_TYPES = [
  "PolicyAuditRecorded",
  "AuditEntryRecorded",
  "ApprovalRequested",
  "ApprovalResolved",
  "ToolApprovalRequested",
  "ToolApprovalDecided",
  "GuardrailTriggered",
  "ToolCallCompleted",
] as const;

const POLICY_ERROR_RE = /\b(denied|egress|policy|approval|blocked|forbidden|not in allowedHosts|deniedHosts|fail-closed)\b/i;

function parseJsonRecord(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function mapEventRow(row: RawEventRow): PolicyAuditEntry | null {
  const p = parseJsonRecord(row.payload);

  if (row.type === "PolicyAuditRecorded" || row.type === "AuditEntryRecorded") {
    const result = str(p.result)?.toLowerCase();
    const decision: PolicyAuditDecision =
      result === "denied" || result === "failure"
        ? "deny"
        : result === "approval"
          ? "approval"
          : "allow";
    return {
      id: row.id,
      ts: row.ts,
      agentId: row.agent_id,
      runId: row.run_id,
      action: str(p.action) ?? "tool.policy",
      resource: str(p.resource) ?? str(p.toolName) ?? "tool",
      decision,
      reason: str(p.reason) ?? (decision === "deny" ? "Denied by policy" : "Permitted by policy"),
      source: row.type,
    };
  }

  if (row.type === "ApprovalRequested" || row.type === "ToolApprovalRequested") {
    return {
      id: row.id,
      ts: row.ts,
      agentId: row.agent_id,
      runId: row.run_id,
      action: "tool.approval",
      resource: str(p.toolName) ?? str(p.tool) ?? "tool",
      decision: "approval",
      reason: str(p.reason) ?? "Approval requested before execution",
      source: row.type,
    };
  }

  if (row.type === "ApprovalResolved" || row.type === "ToolApprovalDecided") {
    const approved = p.approved === true || str(p.decision)?.toLowerCase() === "approved";
    return {
      id: row.id,
      ts: row.ts,
      agentId: row.agent_id,
      runId: row.run_id,
      action: "tool.approval",
      resource: str(p.toolName) ?? str(p.tool) ?? "tool",
      decision: approved ? "allow" : "deny",
      reason: str(p.reason) ?? (approved ? "Approved" : "Denied"),
      source: row.type,
    };
  }

  if (row.type === "GuardrailTriggered") {
    return {
      id: row.id,
      ts: row.ts,
      agentId: row.agent_id,
      runId: row.run_id,
      action: "guardrail",
      resource: str(p.guardrail) ?? str(p.detector) ?? "guardrail",
      decision: "deny",
      reason: str(p.reason) ?? str(p.message) ?? "Blocked by guardrail",
      source: row.type,
    };
  }

  if (row.type === "ToolCallCompleted") {
    const failed = p.success === false;
    const errText = str(p.error) ?? str(p.result);
    if (!failed || !errText || !POLICY_ERROR_RE.test(errText)) return null;
    const isEgress = /egress|allowedHosts|deniedHosts|outbound/i.test(errText);
    return {
      id: row.id,
      ts: row.ts,
      agentId: row.agent_id,
      runId: row.run_id,
      action: isEgress ? "network.egress" : "tool.policy",
      resource: str(p.toolName) ?? "tool",
      decision: "deny",
      reason: errText,
      source: row.type,
    };
  }

  return null;
}

/**
 * Project recent grant/deny/approval policy decisions for an agent or run
 * from `cortex_events`, newest first.
 */
export function projectPolicyAuditLog(
  db: PolicyAuditDb,
  opts: { readonly agentId?: string; readonly runId?: string; readonly limit?: number },
): PolicyAuditProjection {
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 25)));
  const placeholders = AUDIT_EVENT_TYPES.map(() => "?").join(", ");
  const where: string[] = [`type IN (${placeholders})`];
  const params: Array<string | number> = [...AUDIT_EVENT_TYPES];

  if (opts.agentId) {
    where.push("agent_id = ?");
    params.push(opts.agentId);
  }
  if (opts.runId) {
    where.push("run_id = ?");
    params.push(opts.runId);
  }

  const sql = `SELECT id, ts, agent_id, run_id, type, payload
    FROM cortex_events
    WHERE ${where.join(" AND ")}
    ORDER BY ts DESC, id DESC
    LIMIT ?`;
  params.push(limit * 4);

  const rows = db.prepare(sql).all(...params) as RawEventRow[];
  const entries: PolicyAuditEntry[] = [];
  for (const row of rows) {
    const mapped = mapEventRow(row);
    if (mapped) {
      entries.push(mapped);
      if (entries.length >= limit) break;
    }
  }

  return { entries, total: entries.length };
}
