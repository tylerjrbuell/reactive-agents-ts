/**
 * Compact 1-line turn receipt pill model (`TurnReceiptPill.svelte`).
 *
 * Reads purely from the existing `TrustReceipt` payload (plus optional turn tool-call
 * failure kinds) with zero new stores or parallel tables. Surfaces honest 3-state
 * deterministic Check verification alongside grounding and policy-refusal states:
 * - `Verified · N checks` (or `Verified · 1 check`) when deterministic checks verified
 * - `Tool-backed` for a clean tool-backed run (no evidence gap, no deterministic check configured)
 * - `Partially grounded` when partially grounded with a gap, checks unverified, or checks failed
 * - `Refused by policy` when policy refused (`failureKind === "refused"` or `policyRefused`)
 * - `Ungrounded` when the answer has no grounding evidence
 */

/** Honest grounding / verification tier shown on the turn receipt pill. */
export type TurnReceiptPillTier = "verified" | "tool-backed" | "partial" | "refused" | "ungrounded" | "conversation";

/** Semantic tone mapped to Bench `--cortex-*` tokens. */
export type TurnReceiptPillTone = "ok" | "warn" | "bad" | "neutral";

/** Derived 1-line pill view model for an assistant turn. */
export interface TurnReceiptPill {
  readonly tier: TurnReceiptPillTier;
  readonly tone: TurnReceiptPillTone;
  /** Compact 1-line label (clamped with ellipsis in the component). */
  readonly label: string;
  /** Tooltip text explaining what was actually verified or why it is flagged. */
  readonly title: string;
  /** Number of deterministic checks/assertions when verified. */
  readonly checkCount?: number;
}

/** Minimal tool-call slice read for policy refusal detection. */
export interface PillToolCallLike {
  readonly name?: string;
  readonly status?: string;
  readonly error?: string;
  readonly failureKind?: string;
}

/** Input to {@link turnReceiptPillOf}. */
export interface TurnReceiptPillInput {
  readonly receipt?: Readonly<Record<string, unknown>>;
  readonly toolCalls?: readonly PillToolCallLike[];
  readonly streaming?: boolean;
  /** True when an earlier completed turn in the same session was tool-grounded or delivered an AgentMessageCard. */
  readonly priorGrounded?: boolean;
}

/** Minimal turn shape for {@link hasPriorGroundedTurn}. */
export interface PriorGroundedTurnLike {
  readonly role: "user" | "assistant";
  readonly content?: string;
  readonly streaming?: boolean;
  readonly toolCalls?: readonly PillToolCallLike[];
  readonly toolsUsed?: readonly string[];
  readonly receipt?: Readonly<Record<string, unknown>>;
}

import { isCleanToolBackedReceipt, isMetaToolName, isMetaToolOnlyRun, receiptViewOf } from "@reactive-agents/ui-core";
import { parseAgentMessageEnvelope } from "./agent-message-envelope.js";
import { cleanCheckEvidence } from "./receipt-checks.js";

/**
 * True when at least one earlier completed assistant turn in the same session was
 * tool-grounded (succeeded external tool calls or `tool-grounded` receipt) or delivered an
 * `AgentMessageCard` (autonomous run / worker report envelope). Meta-tool-only turns
 * (e.g. `activate-skill` alone) do not count as prior external grounding.
 */
export function hasPriorGroundedTurn(
  turns: readonly PriorGroundedTurnLike[],
  currentIndex: number,
): boolean {
  const limit = Math.min(currentIndex, turns.length);
  for (let i = 0; i < limit; i++) {
    const t = turns[i];
    if (!t || t.streaming === true) continue;
    if (t.content && parseAgentMessageEnvelope(t.content) !== null) return true;
    if (t.role !== "assistant") continue;
    const verdict = t.receipt ? strOf(t.receipt.verdict) : undefined;
    if (verdict === "tool-grounded") return true;
    if (
      t.toolCalls?.some(
        (c) => c.status === "done" && (c.name === undefined || !isMetaToolName(c.name)),
      )
    ) {
      return true;
    }
    if (
      t.toolsUsed?.some((name) => !isMetaToolName(name)) &&
      verdict !== "failed" &&
      verdict !== "ungrounded"
    ) {
      return true;
    }
  }
  return false;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const strOf = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

const numOf = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** Detect whether a receipt or tool-call list records a policy refusal. */
export function isPolicyRefused(
  receipt: Readonly<Record<string, unknown>> | undefined,
  toolCalls?: readonly PillToolCallLike[],
): { readonly refused: boolean; readonly detail?: string } {
  if (receipt) {
    if (receipt.policyRefused === true) {
      return { refused: true, detail: strOf(receipt.policyRefusalReason) ?? strOf(receipt.reason) };
    }
    if (receipt.failureKind === "refused" || receipt.terminatedBy === "policy-refused") {
      return { refused: true, detail: strOf(receipt.reason) ?? strOf(receipt.error) };
    }
    if (Array.isArray(receipt.checks)) {
      for (const item of receipt.checks) {
        if (isRecord(item) && (item.status === "refused" || item.failureKind === "refused")) {
          return { refused: true, detail: strOf(item.evidence) ?? strOf(item.reason) ?? strOf(item.label) };
        }
      }
    }
    if (Array.isArray(receipt.interventions)) {
      for (const item of receipt.interventions) {
        if (!isRecord(item)) continue;
        const actor = strOf(item.actor) ?? "";
        const ev = strOf(item.evidence) ?? "";
        const changed = strOf(item.whatChanged) ?? "";
        if (
          /policy|refus/i.test(actor) &&
          /refus|denied|blocked|outside working root/i.test(`${ev} ${changed}`)
        ) {
          return { refused: true, detail: ev || changed };
        }
      }
    }
  }
  if (toolCalls) {
    for (const tc of toolCalls) {
      if (tc.failureKind === "refused") {
        return { refused: true, detail: strOf(tc.error) ?? (tc.name ? `${tc.name} refused by policy` : undefined) };
      }
    }
  }
  return { refused: false };
}

/** Count deterministic checks/assertions in a receipt. */
function countVerifiedChecks(receipt: Readonly<Record<string, unknown>>): number {
  const checkResult = isRecord(receipt.checkResult) ? receipt.checkResult : undefined;
  const assertionsRun = checkResult ? numOf(checkResult.assertionsRun) : undefined;
  if (assertionsRun !== undefined && assertionsRun > 0) return assertionsRun;
  if (Array.isArray(receipt.checks) && receipt.checks.length > 0) {
    let total = 0;
    for (const item of receipt.checks) {
      if (!isRecord(item)) continue;
      if (Array.isArray(item.assertions) && item.assertions.length > 0) {
        total += item.assertions.length;
      } else {
        total += 1;
      }
    }
    if (total > 0) return total;
  }
  return 1;
}

/**
 * Derive the compact 1-line receipt pill for a finished assistant turn.
 * Returns `null` while streaming or when no receipt/refusal signal warrants a pill.
 */
export function turnReceiptPillOf(input: TurnReceiptPillInput): TurnReceiptPill | null {
  if (input.streaming === true) return null;
  const receipt = input.receipt;
  const refusal = isPolicyRefused(receipt, input.toolCalls);
  if (refusal.refused) {
    const cleanDetail = refusal.detail ? cleanCheckEvidence(refusal.detail) : undefined;
    return {
      tier: "refused",
      tone: "bad",
      label: "Refused by policy",
      title: cleanDetail
        ? `Refused by policy: ${cleanDetail}. Click to inspect the receipt.`
        : "Action refused by policy. Click to inspect the receipt.",
    };
  }
  if (!receipt) return null;

  const checkResult = isRecord(receipt.checkResult) ? receipt.checkResult : undefined;
  const checkVerdict = strOf(receipt.checkVerdict) ?? (checkResult ? strOf(checkResult.verdict) : undefined);

  if (checkVerdict === "verified") {
    const count = countVerifiedChecks(receipt);
    const noun = count === 1 ? "check" : "checks";
    const reason = checkResult ? strOf(checkResult.reason) : undefined;
    return {
      tier: "verified",
      tone: "ok",
      label: `Verified · ${count} ${noun}`,
      title: reason
        ? `Deterministic checks verified (${count} ${noun}): ${reason}. Click to inspect.`
        : `Deterministic checks verified (${count} ${noun}). Click to inspect.`,
      checkCount: count,
    };
  }

  const verdict = strOf(receipt.verdict);
  // Before the check branches: the shared view names the gap (for example a spilled result nobody read).
  if (verdict === "partially-grounded") {
    const view = receiptViewOf(receipt);
    const meaning = view.state === "present" ? view.verdict.meaning : "";
    const clean = isCleanToolBackedReceipt(receipt);
    return {
      tier: clean ? "tool-backed" : "partial",
      tone: clean ? "neutral" : "warn",
      label: view.state === "present" ? view.verdict.label : "Partially grounded",
      title: `${meaning} Click to inspect the receipt.`,
    };
  }

  if (checkVerdict === "failed") {
    const failed = checkResult && Array.isArray(checkResult.failedAssertions) ? checkResult.failedAssertions.length : 0;
    const reason = checkResult ? strOf(checkResult.reason) : undefined;
    return {
      tier: "partial",
      tone: "warn",
      label: "Partially grounded",
      title: reason
        ? `Deterministic check failed: ${reason}. Click to inspect.`
        : failed > 0
          ? `${failed} deterministic check assertion(s) failed. Click to inspect.`
          : "Deterministic check failed. Click to inspect.",
    };
  }

  if (checkVerdict === "unverified") {
    const reason = checkResult ? strOf(checkResult.reason) : undefined;
    const strength = checkResult ? strOf(checkResult.strength) : undefined;
    const detail =
      reason ??
      (strength === "weak"
        ? "Only weak checks ran (cannot verify semantic correctness)"
        : "Deterministic checks did not verify all claims");
    return {
      tier: "partial",
      tone: "warn",
      label: "Partially grounded",
      title: `${detail}. Click to inspect.`,
    };
  }

  if (verdict === "ungrounded" && receipt.replayed !== true) {
    const invokedNames: string[] = [];
    if (Array.isArray(receipt.toolsUsed)) {
      for (const t of receipt.toolsUsed) {
        if (typeof t === "string" && t.trim().length > 0) invokedNames.push(t.trim());
      }
    }
    if (input.toolCalls) {
      for (const tc of input.toolCalls) {
        if (typeof tc.name === "string" && tc.name.trim().length > 0) invokedNames.push(tc.name.trim());
      }
    }
    if (isMetaToolOnlyRun(invokedNames)) {
      return {
        tier: "ungrounded",
        tone: "neutral",
        label: "Skill / meta-tool only",
        title: "Skill / meta-tool call only — no external workspace or web checks run. Click to inspect the receipt.",
      };
    }
    const stats = isRecord(receipt.toolCallStats) ? receipt.toolCallStats : undefined;
    const statsTotal = (stats ? numOf(stats.ok) ?? 0 : 0) + (stats ? numOf(stats.failed) ?? 0 : 0);
    const receiptTools = Array.isArray(receipt.toolsUsed) ? receipt.toolsUsed.length : 0;
    const zeroTools = (input.toolCalls?.length ?? 0) === 0 && statsTotal === 0 && receiptTools === 0;
    if (input.priorGrounded === true && zeroTools) {
      return {
        tier: "conversation",
        tone: "neutral",
        label: "From conversation",
        title: "Answered from earlier tool-grounded turns in this conversation. Click to inspect the receipt.",
      };
    }
    return {
      tier: "ungrounded",
      tone: "neutral",
      label: "Ungrounded",
      title: "Answer was produced without tool or check evidence. Click to inspect the receipt.",
    };
  }

  return null;
}
