/**
 * model-escalation-fact.ts — the one mapping from the run ledger's
 * `model-escalation` entry to the receipt's `ModelEscalationFact`.
 *
 * The kernel writes the entry (`recordModelEscalation`); `deriveTaskOutcome`
 * (the single owner of the receipt, shared by `run()` and `runStream()`) calls
 * this and hands the result to `computeTrustReceipt`. A run that never
 * escalated has no entry, so the receipt gets no `modelEscalation` key.
 *
 * One target model means at most one escalation per run (after the switch the
 * run is already on the target), so the first entry is the whole story. A
 * sub-agent's merged entry (`pass: "sub-agent:<name>"`) is the child's, never
 * the parent's.
 */
import type { ModelEscalationFact, ModelEscalationReason } from "@reactive-agents/core";

const REASONS: readonly string[] = ["entropy", "stall", "empty-args"];

const isReason = (v: unknown): v is ModelEscalationReason => typeof v === "string" && REASONS.includes(v);

/** Read the run's own escalation off the ledger; `undefined` when it never escalated. */
export function modelEscalationFactOf(
  ledger: ReadonlyArray<{ readonly kind: string; readonly pass?: string }> | undefined,
): ModelEscalationFact | undefined {
  for (const e of ledger ?? []) {
    if (e.kind !== "model-escalation") continue;
    if (e.pass !== undefined && e.pass.startsWith("sub-agent:")) continue;
    if (!("fromModel" in e) || !("toModel" in e) || !("reason" in e) || !("iteration" in e)) continue;
    const { fromModel, toModel, reason, iteration } = e;
    if (typeof fromModel !== "string" || typeof toModel !== "string" || !isReason(reason)) continue;
    if (typeof iteration !== "number" || !Number.isFinite(iteration)) continue;
    return { fromModel, toModel, reason, iteration };
  }
  return undefined;
}
