// File: src/kernel/state/terminal-receipt-facts.ts
//
// The receipt facts the kernel's terminal record carries (one-terminal-outcome
// spec §3.1, wiki/Architecture/Design-Specs/2026-12-17-one-terminal-outcome.md):
// the run's substantive tool calls, the harness interventions, and the declared
// deliverables graded against the contract the pass actually ran with.
//
// Before this module the runtime rebuilt all three for the trust receipt from
// `reasoningSteps` and a task-text RECOMPILE of the run contract
// (`packages/runtime/src/builder/helpers.ts`), so the receipt could grade a
// different contract than the kernel judged. The rules below are moved from
// there unchanged; the strategy mint (`finalizeStrategyResult`) computes them
// once and the runtime reads them off `TerminalOutcome`.
//
// Leaf module, pure: no loop state, no fs, no LLM.

import { deriveInterventionsFromSteps, META_TOOLS, HARNESS_PSEUDO_TOOLS } from "@reactive-agents/core";
import type { DeliverableReceipt, InterventionReceipt, ToolCallFailureKind } from "@reactive-agents/core";
import { REQUEST_USER_INPUT_TOOL_NAME } from "@reactive-agents/tools";
import { ABSTAIN_TOOL_NAME } from "../capabilities/act/meta-tool-handlers.js";
import { verifyDelivery } from "../capabilities/verify/delivery-authority.js";
import { outputContains } from "../capabilities/verify/post-conditions.js";
import { computeDeliverableReport } from "../contract/deliverable-report.js";
import type { RunContract } from "../contract/run-contract.js";
import { entriesOfKind, type RunLedger } from "../ledger/run-ledger.js";
import type { ReasoningStep } from "../../types/index.js";

/** One substantive tool call as the trust receipt grades it. */
export interface ReceiptToolCall {
  readonly name: string;
  readonly ok: boolean;
  /** Fingerprint of the call's arguments ({@link toolCallTarget}); absent when it has none. */
  readonly target?: string;
  /** The call succeeded and returned no content, so it is no evidence for the answer. */
  readonly empty?: true;
  /** Why a failed call failed, when known (e.g. `"refused"` for policy/posture refusals). */
  readonly failureKind?: ToolCallFailureKind;
}

/**
 * The ledger fields {@link receiptToolCallsFromLedger} reads. Structural, so the
 * kernel's typed `RunLedger` and the runtime's forwarded mirror of it both fit.
 */
export interface ReceiptLedgerEntryLike {
  readonly kind: string;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly success?: boolean;
  readonly empty?: boolean;
  readonly failureKind?: ToolCallFailureKind;
  readonly refused?: boolean;
  readonly args?: unknown;
  readonly pass?: string;
}

/**
 * Whether a tool name counts as SUBSTANTIVE grounding evidence for the trust
 * receipt. Excluded, per the kernel's own "not real work" classification:
 *
 * - `META_TOOLS`: harness inline tools (final-answer, task-complete, brief,
 *   pulse, recall, ...). Every kernel run ends via `final-answer`, so counting
 *   it would grade pure-knowledge answers "tool-grounded".
 * - `HARNESS_PSEUDO_TOOLS`: harness-injected observation pseudo-names (system,
 *   completion-guard, abstention-legitimacy).
 * - `ABSTAIN_TOOL_NAME` ("abstain", not in META_TOOLS): the termination
 *   meta-tool. The receipt's abstained rule reads `terminatedBy`, never tool calls.
 * - `REQUEST_USER_INPUT_TOOL_NAME`: the interaction pause tool; a resumed run
 *   can still carry it.
 *
 * All names import from their owning packages, so no copy can drift.
 */
export function isSubstantiveReceiptTool(name: string): boolean {
  return (
    !META_TOOLS.has(name) &&
    !HARNESS_PSEUDO_TOOLS.has(name) &&
    name !== ABSTAIN_TOOL_NAME &&
    name !== REQUEST_USER_INPUT_TOOL_NAME
  );
}

/**
 * A stable fingerprint of what a tool call was ABOUT, so the trust receipt can
 * tell a retry of the same attempt from a call to something else entirely. Two
 * `file-read`s are the same evidence attempt only when they name the same file.
 *
 * Key order is normalised, because a model may emit the same arguments in a
 * different order across turns and that must not read as a different target.
 */
export function toolCallTarget(args: unknown): string | undefined {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
    const entries = Object.entries(args as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    if (entries.length === 0) return undefined
    try {
        return JSON.stringify(entries)
    } catch {
        return undefined // circular / non-serialisable — no fingerprint, stays unresolved
    }
}

/**
 * The run's own substantive tool calls, from the run ledger: each
 * `tool-invocation` paired with its `tool-result` by call id (`ok` false when
 * no result matches or the call has no id), the target fingerprinted from its
 * arguments.
 *
 * A delegated child's merged entries (stamped `sub-agent:<name>`) are the
 * CHILD's calls, not this run's. Child call ids restart per run ("call-0-0"),
 * so a child's result would also overwrite the parent's own outcome for the
 * same id; they are dropped. A child's outcome reaches the parent through its
 * spawn call.
 *
 * `empty` marks a call whose successful result had no content. It is left off
 * when the same call wrote an artifact (a proven write needs no reply), and
 * when an id reused across passes also has a result with content.
 */
export function receiptToolCallsFromLedger(
  ledger: ReadonlyArray<ReceiptLedgerEntryLike> | undefined,
): readonly ReceiptToolCall[] {
  if (!ledger || ledger.length === 0) return [];
  const own = ledger.filter((e) => !(typeof e.pass === "string" && e.pass.startsWith("sub-agent:")));
  const okByCallId = new Map<string, boolean>();
  const failureKindByCallId = new Map<string, ToolCallFailureKind>();
  const emptyCallIds = new Set<string>();
  const provenCallIds = new Set<string>();
  for (const e of own) {
    if (typeof e.toolCallId !== "string") continue;
    if (e.kind === "artifact") provenCallIds.add(e.toolCallId);
    if (e.kind === "tool-result" && typeof e.success === "boolean") {
      okByCallId.set(e.toolCallId, e.success);
      if (e.success) {
        (e.empty === true ? emptyCallIds : provenCallIds).add(e.toolCallId);
        failureKindByCallId.delete(e.toolCallId);
      } else {
        const kind: ToolCallFailureKind | undefined =
          e.failureKind ?? (e.refused === true ? "refused" : undefined);
        if (kind !== undefined) failureKindByCallId.set(e.toolCallId, kind);
        else failureKindByCallId.delete(e.toolCallId);
      }
    }
  }
  const result: ReceiptToolCall[] = [];
  for (const e of own) {
    if (e.kind !== "tool-invocation" || !e.toolName) continue;
    if (!isSubstantiveReceiptTool(e.toolName)) continue;
    const ok = typeof e.toolCallId === "string" ? (okByCallId.get(e.toolCallId) ?? false) : false;
    const empty = ok && typeof e.toolCallId === "string" && emptyCallIds.has(e.toolCallId) && !provenCallIds.has(e.toolCallId);
    const failureKind = !ok && typeof e.toolCallId === "string" ? failureKindByCallId.get(e.toolCallId) : undefined;
    const target = toolCallTarget(e.args);
    result.push({
      name: e.toolName,
      ok,
      ...(target !== undefined ? { target } : {}),
      ...(empty ? { empty: true as const } : {}),
      ...(failureKind !== undefined ? { failureKind } : {}),
    });
  }
  return result;
}

/**
 * The declared deliverables × produced-status for `contract`, graded by the one
 * artifact authority (`computeDeliverableReport` → `verify`). Only the ledger's
 * `artifact` entries are handed over (all passes, a delegated child's included:
 * a delegated write is the parent's deliverable), and only when there are any;
 * otherwise `verify` falls back to the step scan.
 *
 * Null when the contract declares no deliverable (pure Q&A).
 */
export function receiptDeliverables(
  contract: RunContract,
  steps: readonly ReasoningStep[],
  output: string,
  ledger: RunLedger | undefined,
): readonly DeliverableReceipt[] | null {
  if (contract.deliverables.length === 0) return null;
  const artifacts = entriesOfKind(ledger, "artifact");
  const report = computeDeliverableReport(contract, steps, output, artifacts.length > 0 ? { ledger: artifacts } : undefined);
  return report.length > 0 ? report : null;
}

/**
 * Pointer to one `answer-section` (`OutputContains`) row inside
 * `TerminalOutcome.deliverables`, carried so the runtime fold can re-evaluate
 * answer-section deliverables against the shipped output if a post-kernel
 * stage changed it (e.g. verification `onReject: "block"` withholding output
 * to `""`, or `sanitizeOutput` stripping tags) without recompiling the run
 * contract or scanning steps.
 */
export interface OutputDeliverableCheck {
  /** Index of the deliverable row inside `TerminalOutcome.deliverables`. */
  readonly index: number;
  /** Exact `OutputContains` pattern from the run contract's deliverable matcher. */
  readonly pattern: string;
}

/**
 * Extract the `OutputContains` deliverable checks from `contract`, aligned by
 * index with {@link receiptDeliverables}. Empty when the contract declares no
 * output-matched deliverable.
 */
export function outputDeliverableChecks(contract: RunContract): readonly OutputDeliverableCheck[] {
  const checks: OutputDeliverableCheck[] = [];
  for (let i = 0; i < contract.deliverables.length; i++) {
    const d = contract.deliverables[i];
    if (d !== undefined && d.matcher.kind === "OutputContains") {
      checks.push({ index: i, pattern: d.matcher.pattern });
    }
  }
  return checks;
}

/**
 * Re-evaluate ONLY the output-matched (`OutputContains`) deliverable rows
 * against `shippedOutput`, using the same `verifyDelivery` authority the
 * kernel used. File/artifact rows stay untouched. Returns the original array
 * when no row changes.
 */
export function regradeOutputDeliverables(
  deliverables: readonly DeliverableReceipt[],
  checks: readonly OutputDeliverableCheck[],
  shippedOutput: string,
): readonly DeliverableReceipt[] {
  if (deliverables.length === 0 || checks.length === 0) return deliverables;
  let changed = false;
  const next = deliverables.slice();
  for (const c of checks) {
    const row = next[c.index];
    if (row === undefined) continue;
    const produced = verifyDelivery([outputContains(c.pattern)], { steps: [], output: shippedOutput }).met.length === 1;
    if (row.produced !== produced) {
      next[c.index] = { spec: row.spec, produced };
      changed = true;
    }
  }
  return changed ? next : deliverables;
}

/** The receipt facts a terminal outcome carries (see `TerminalOutcome`). */
export interface TerminalReceiptFacts {
  readonly toolCalls: readonly ReceiptToolCall[];
  readonly interventions: readonly InterventionReceipt[];
  /** Absent when the run had no contract to grade against. */
  readonly deliverables?: readonly DeliverableReceipt[] | null;
  /** Present only when the graded contract declares at least one `OutputContains` deliverable. */
  readonly outputDeliverableChecks?: readonly OutputDeliverableCheck[];
}

/**
 * All receipt facts for one terminal, in one call. `contract` is the contract
 * the pass ran with; when there is none, `deliverables` is left ABSENT (not
 * null), so a reader can tell "the kernel did not grade" from "nothing declared".
 */
export function terminalReceiptFacts(args: {
  readonly ledger: RunLedger;
  readonly steps: readonly ReasoningStep[];
  readonly output: string;
  readonly contract: RunContract | undefined;
}): TerminalReceiptFacts {
  const deliverables =
    args.contract !== undefined
      ? receiptDeliverables(args.contract, args.steps, args.output, args.ledger)
      : undefined;
  const checks =
    args.contract !== undefined && deliverables !== null && deliverables !== undefined
      ? outputDeliverableChecks(args.contract)
      : [];
  return {
    toolCalls: receiptToolCallsFromLedger(args.ledger),
    interventions: deriveInterventionsFromSteps(args.steps),
    ...(args.contract !== undefined ? { deliverables } : {}),
    ...(checks.length > 0 ? { outputDeliverableChecks: checks } : {}),
  };
}
