/**
 * substrate/checklist-terminal.ts — the todo list's terminal, shared by every
 * strategy (AGENTS.md pitfall 12: outcome logic in the shared substrate).
 *
 * `runStrategy` calls {@link withChecklistReconciliation} on the minted result:
 *   - the run's todo outcome rides `metadata.extensions.checklist`
 *     ({@link ChecklistReconciliation}); rows left without evidence are listed
 *     there as `unresolved` and traced as one `checklist-unresolved` guard
 *     (outcome `warn`).
 *
 * Open rows never cap the status: todo rows are advisory and never decide
 * done-ness (core checklist law); the contract requirements do. The record
 * makes them visible instead of silently open.
 */
import { Effect } from "effect";
import type { ReasoningMetadata } from "../../types/index.js";
import type { RunLedger } from "../../kernel/ledger/run-ledger.js";
import { emitGuardFired } from "../../kernel/utils/diagnostics.js";
import {
  checklistReconciliation,
  type ChecklistReconciliation,
} from "../../kernel/capabilities/verify/checklist-evidence.js";

/** Guard name of the trace record listing rows that ended without evidence. */
export const CHECKLIST_UNRESOLVED_GUARD = "checklist-unresolved";

/**
 * Attach the run's todo outcome to `metadata.extensions.checklist` and trace
 * its unresolved rows. Identity for a run that kept no todo list.
 */
export function withChecklistReconciliation<R extends { readonly metadata: ReasoningMetadata }>(
  result: R,
  ledger: RunLedger,
  taskId: string,
): Effect.Effect<R> {
  const report: ChecklistReconciliation | undefined = checklistReconciliation(ledger);
  if (report === undefined) return Effect.succeed(result);
  const next: R = { ...result, metadata: { ...result.metadata, extensions: { ...result.metadata.extensions, checklist: report } } };
  if (report.unresolved.length === 0) return Effect.succeed(next);
  return emitGuardFired({
    taskId,
    iteration: 0,
    guard: CHECKLIST_UNRESOLVED_GUARD,
    outcome: "warn",
    reason: `${report.unresolved.length} of ${report.total} todo rows ended with no evidence: ${report.unresolved.map((u) => `${u.id} "${u.title}"`).join(", ")}`,
    metadata: { unresolved: report.unresolved, done: report.done, total: report.total },
  }).pipe(Effect.as(next));
}
