// Extracts `approval-judged` run-ledger facts (autonomous `Answer for me`
// approval decisions) from `ledger-entry` trace events.
//
// The kernel appends an `approval-judged` entry to the run ledger when the
// System-1 judgment or the deterministic red-line floor decides a tool approval.
// @reactive-agents/trace forwards ledger entries untyped, so every field is
// narrowed here with runtime guards. Only whitelisted fields are copied: tool
// args and any other payload on the entry never reach debrief or replay output.

import type { TraceEvent } from "@reactive-agents/trace";

export type ApprovalEffect = "read" | "write" | "destructive" | "unknown";
export type ApprovalTier = "system1" | "redline";
export type ApprovalDecision = "approve" | "deny" | "escalate-to-human";

/** One audited autonomous approval decision, whitelisted fields only. */
export type ApprovalJudgment = {
  readonly iter: number;
  readonly toolName: string;
  readonly effect: ApprovalEffect;
  readonly tier: ApprovalTier;
  readonly model?: string;
  readonly decision: ApprovalDecision;
  readonly confidence?: number;
  readonly rationale: string;
  readonly latencyMs: number;
};

const MAX_RATIONALE = 200;

const EFFECTS: readonly string[] = ["read", "write", "destructive", "unknown"];
const TIERS: readonly string[] = ["system1", "redline"];
const DECISIONS: readonly string[] = ["approve", "deny", "escalate-to-human"];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isEffect = (v: unknown): v is ApprovalEffect => typeof v === "string" && EFFECTS.includes(v);
const isTier = (v: unknown): v is ApprovalTier => typeof v === "string" && TIERS.includes(v);
const isDecision = (v: unknown): v is ApprovalDecision => typeof v === "string" && DECISIONS.includes(v);
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const clip = (s: string, max: number): string => (s.length <= max ? s : s.slice(0, max - 1) + "…");

/** Narrow one raw ledger entry; `undefined` when not a well-formed approval-judged entry. */
function toJudgment(entry: unknown, eventIter: number): ApprovalJudgment | undefined {
  if (!isRecord(entry) || entry.kind !== "approval-judged") return undefined;
  const { toolName, effect, tier, decision, rationale, latencyMs, model, confidence, iteration } = entry;
  if (typeof toolName !== "string" || !isEffect(effect) || !isTier(tier) || !isDecision(decision)) {
    return undefined;
  }
  if (typeof rationale !== "string" || !isFiniteNumber(latencyMs)) return undefined;
  return {
    iter: isFiniteNumber(iteration) ? iteration : eventIter,
    toolName,
    effect,
    tier,
    ...(typeof model === "string" ? { model } : {}),
    decision,
    ...(isFiniteNumber(confidence) ? { confidence } : {}),
    rationale: clip(rationale, MAX_RATIONALE),
    latencyMs,
  };
}

/**
 * Pull every `approval-judged` entry out of the `ledger-entry` events of a run,
 * in trace order. Malformed entries and other ledger entry kinds are skipped.
 */
export function judgmentsFromLedgerEvent(ev: TraceEvent): readonly ApprovalJudgment[] {
  if (ev.kind !== "ledger-entry") return [];
  const out: ApprovalJudgment[] = [];
  for (const entry of ev.entries) {
    const j = toJudgment(entry, ev.iter);
    if (j) out.push(j);
  }
  return out;
}

/** Extract all approval judgments from a run's trace events. */
export function extractApprovalJudgments(events: readonly TraceEvent[]): readonly ApprovalJudgment[] {
  return events.flatMap(judgmentsFromLedgerEvent);
}
