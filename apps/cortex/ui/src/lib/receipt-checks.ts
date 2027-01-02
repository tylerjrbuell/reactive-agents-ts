/**
 * Pure projection of deterministic `Check` evidence rows for the Unified Inspector
 * Receipt panel (`ReceiptChecksPanel.svelte`, hosted in both `ChatTurnReceipt.svelte`
 * and `RunReceipt.svelte`).
 *
 * Reads strictly from the existing `TrustReceipt` payload (`checks`, `checkResult`,
 * `checkVerdict`, `deliverables`, `interventions`, `policyRefused`, `failureKind`).
 * Never implies semantic perfection when only weak checks (such as file existence or
 * command exit code) ran.
 */

import { isCleanToolBackedReceipt, isMetaToolOnlyRun } from "@reactive-agents/ui-core";

/** Deterministic 3-state status for one check evidence row. */
export type ReceiptCheckStatus = "pass" | "fail" | "refused";

/** One deterministic check row shown in the Unified Inspector. */
export interface ReceiptCheckRow {
  readonly id: string;
  /** Short human label naming what was checked (e.g. `file-write`, `verifyCommand`, `policyRefused`). */
  readonly label: string;
  readonly status: ReceiptCheckStatus;
  /** Concrete evidence string (e.g. `report.md exists (312 B)`, `exit 0`, `outside working root`). */
  readonly evidence: string;
  readonly strength?: "strong" | "weak" | "none";
}

/** Deterministic checks view model for the Receipt inspector panel. */
export interface ReceiptChecksView {
  readonly verdict: "verified" | "unverified" | "failed" | "refused" | null;
  readonly rows: readonly ReceiptCheckRow[];
  /** Honest caveat when checks are weak or only verified file existence / command exit. */
  readonly caveat?: string;
  readonly uncoveredClaims: readonly string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const strOf = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

const strengthOf = (v: unknown): "strong" | "weak" | "none" | undefined =>
  v === "strong" || v === "weak" || v === "none" ? v : undefined;

const statusOf = (v: unknown): ReceiptCheckStatus | undefined =>
  v === "pass" || v === "fail" || v === "refused" ? v : undefined;

const VERDICT_SET = new Set(["verified", "unverified", "failed"]);

const DEFAULT_EVIDENCE_MAX_LEN = 180;

/**
 * Strip LLM-facing scaffolding wrappers (`[Recovery guidance: ...]`, `[Tool error: ...]`)
 * for human-facing check / refusal summaries and truncate cleanly at the last whitespace
 * boundary before `maxLen` + `"…"` (never mid-word).
 */
export function cleanCheckEvidence(raw: string, maxLen = DEFAULT_EVIDENCE_MAX_LEN): string {
  // 1. Remove `[Recovery guidance: ...]` blocks (closed or pre-truncated unclosed tails).
  let cleaned = raw.replace(/\[Recovery guidance:[\s\S]*?(?:\]|$)/gi, " ");
  // 2. Unwrap `[Tool error: <inner>]` (or unclosed `[Tool error: <inner>`).
  cleaned = cleaned.replace(/\[Tool error:\s*([\s\S]*?)(?:\]|$)/gi, "$1");
  // 3. Collapse whitespace and trim.
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (cleaned === "") {
    cleaned = raw.replace(/\s+/g, " ").trim();
  }
  if (cleaned.length <= maxLen) return cleaned;

  const slice = cleaned.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLen * 0.4) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\-–—]+$/, "").trimEnd()}…`;
}

/** Options for {@link receiptChecksOf}. */
export interface ReceiptChecksOptions {
  /** Tool names invoked during the turn (including meta-tools such as `activate-skill`). */
  readonly invokedTools?: readonly string[];
}

/**
 * Project deterministic `Check` evidence rows and honest caveats from a `TrustReceipt`.
 */
export function receiptChecksOf(
  receipt: Readonly<Record<string, unknown>> | null | undefined,
  options?: ReceiptChecksOptions,
): ReceiptChecksView {
  if (!receipt) return { verdict: null, rows: [], uncoveredClaims: [] };

  const rows: ReceiptCheckRow[] = [];
  const uncoveredClaims: string[] = [];
  const seenKeys = new Set<string>();
  const pushRow = (row: ReceiptCheckRow): void => {
    const evidence = cleanCheckEvidence(row.evidence);
    const key = `${row.status}:${row.label}:${evidence}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    rows.push({ ...row, evidence });
  };

  let hasStrongCheck = false;
  let hasWeakOrExistenceOnly = false;
  let sawRefusal = false;

  // 1. Explicit `checks` array (DeclaredCheck[] or pre-shaped check rows).
  if (Array.isArray(receipt.checks)) {
    receipt.checks.forEach((raw, idx) => {
      if (!isRecord(raw)) return;
      const id = strOf(raw.id) ?? `check-${idx + 1}`;
      const strength = strengthOf(raw.strength);
      if (strength === "strong") hasStrongCheck = true;
      if (strength === "weak" || strength === "none") hasWeakOrExistenceOnly = true;

      // Pre-shaped check row ({ id, label, status, evidence })
      const directStatus = statusOf(raw.status);
      if (directStatus !== undefined) {
        if (directStatus === "refused") sawRefusal = true;
        pushRow({
          id,
          label: strOf(raw.label) ?? id,
          status: directStatus,
          evidence: strOf(raw.evidence) ?? strOf(raw.detail) ?? strOf(raw.reason) ?? (directStatus === "pass" ? "Passed" : directStatus === "refused" ? "Refused by policy" : "Failed"),
          ...(strength !== undefined ? { strength } : {}),
        });
        return;
      }

      // Framework `DeclaredCheck` ({ id, strength, claimsCovered, assertions: [{ name, passed, detail? }] })
      if (Array.isArray(raw.assertions) && raw.assertions.length > 0) {
        raw.assertions.forEach((a, aIdx) => {
          if (!isRecord(a)) return;
          const name = strOf(a.name) ?? `${id} #${aIdx + 1}`;
          const refused = a.failureKind === "refused" || a.status === "refused";
          const passed = a.passed === true && !refused;
          if (refused) sawRefusal = true;
          const detail = strOf(a.detail) ?? strOf(a.evidence);
          const claims = Array.isArray(raw.claimsCovered)
            ? raw.claimsCovered.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
            : [];
          const fallbackEvidence =
            detail ??
            (claims.length > 0
              ? `${passed ? "Verified" : refused ? "Refused" : "Failed"} (${claims.join(", ")})`
              : passed
                ? "Assertion passed"
                : refused
                  ? "Refused by policy"
                  : "Assertion failed");
          pushRow({
            id: `${id}:${aIdx}`,
            label: name,
            status: refused ? "refused" : passed ? "pass" : "fail",
            evidence: fallbackEvidence,
            ...(strength !== undefined ? { strength } : {}),
          });
        });
      }
    });
  }

  // 2. Framework `checkResult` (`CheckEvaluationResult`).
  const checkResult = isRecord(receipt.checkResult) ? receipt.checkResult : undefined;
  const checkResultStrength = checkResult ? strengthOf(checkResult.strength) : undefined;
  if (checkResultStrength === "strong") hasStrongCheck = true;
  if (checkResultStrength === "weak" || checkResultStrength === "none") hasWeakOrExistenceOnly = true;

  if (checkResult) {
    if (Array.isArray(checkResult.uncoveredClaims)) {
      for (const c of checkResult.uncoveredClaims) {
        if (typeof c === "string" && c.trim().length > 0 && !uncoveredClaims.includes(c.trim())) {
          uncoveredClaims.push(c.trim());
        }
      }
    }
    const failedAssertions = Array.isArray(checkResult.failedAssertions)
      ? checkResult.failedAssertions.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    const assertionsRun = typeof checkResult.assertionsRun === "number" ? checkResult.assertionsRun : 0;
    const reason = strOf(checkResult.reason);

    if (rows.length === 0) {
      if (failedAssertions.length > 0) {
        failedAssertions.forEach((name, idx) => {
          pushRow({
            id: `failed-assertion-${idx}`,
            label: name,
            status: "fail",
            evidence: reason ?? "Strong check assertion failed",
            ...(checkResultStrength !== undefined ? { strength: checkResultStrength } : {}),
          });
        });
      } else if (assertionsRun > 0) {
        pushRow({
          id: "check-evaluation",
          label: "Deterministic check",
          status: checkResult.verdict === "verified" ? "pass" : "fail",
          evidence: reason
            ? `${assertionsRun} assertion${assertionsRun === 1 ? "" : "s"} run · ${reason}`
            : `${assertionsRun} assertion${assertionsRun === 1 ? "" : "s"} passed`,
          ...(checkResultStrength !== undefined ? { strength: checkResultStrength } : {}),
        });
      } else if (reason) {
        pushRow({
          id: "check-evaluation-reason",
          label: "Deterministic check",
          status: "fail",
          evidence: reason,
          ...(checkResultStrength !== undefined ? { strength: checkResultStrength } : {}),
        });
      }
    }
  }

  // 3. Declared deliverables (`deliverables: [{ spec, produced }]`).
  if (Array.isArray(receipt.deliverables) && receipt.deliverables.length > 0) {
    hasWeakOrExistenceOnly = true;
    receipt.deliverables.forEach((raw, idx) => {
      if (!isRecord(raw)) return;
      const spec = strOf(raw.spec);
      if (!spec) return;
      const produced = raw.produced === true;
      pushRow({
        id: `deliverable-${idx}`,
        label: "file-write",
        status: produced ? "pass" : "fail",
        evidence: produced ? `${spec} (present)` : `${spec} (missing)`,
        strength: "weak",
      });
    });
  }

  // 4. Deterministic verify-command & policy-refusal interventions.
  if (Array.isArray(receipt.interventions)) {
    receipt.interventions.forEach((raw, idx) => {
      if (!isRecord(raw)) return;
      const actor = strOf(raw.actor) ?? "";
      const evidence = strOf(raw.evidence) ?? "";
      const whatChanged = strOf(raw.whatChanged) ?? "";
      const combined = `${evidence} ${whatChanged}`.trim();

      if (/policy|refus/i.test(actor) && /refus|denied|blocked|outside working root/i.test(combined)) {
        sawRefusal = true;
        pushRow({
          id: `intervention-refused-${idx}`,
          label: "policyRefused",
          status: "refused",
          evidence: evidence || whatChanged || "Action refused by policy",
        });
      } else if (/verify-command|verifycommand|exit-gate|verifier/i.test(actor)) {
        const failed = /fail|exit\s+[1-9]|non-zero|rejected|missing|repair/i.test(combined);
        const passed = /exit\s+0|pass|verified|accepted/i.test(combined);
        if (failed || passed) {
          pushRow({
            id: `intervention-verify-${idx}`,
            label: /verify-command|verifycommand/i.test(actor) ? "verifyCommand" : actor,
            status: failed ? "fail" : "pass",
            evidence: evidence || whatChanged,
            strength: /verify-command|verifycommand/i.test(actor) ? "weak" : undefined,
          });
          if (/verify-command|verifycommand/i.test(actor)) hasWeakOrExistenceOnly = true;
        }
      }
    });
  }

  // 5. Top-level policy refusal markers on the receipt.
  if (
    receipt.policyRefused === true ||
    receipt.failureKind === "refused" ||
    receipt.terminatedBy === "policy-refused"
  ) {
    sawRefusal = true;
    const reason =
      strOf(receipt.policyRefusalReason) ??
      strOf(receipt.reason) ??
      strOf(receipt.error) ??
      "Tool or action refused by policy";
    pushRow({
      id: "policy-refused",
      label: "policyRefused",
      status: "refused",
      evidence: reason,
    });
  }

  const rawVerdict = strOf(receipt.checkVerdict) ?? (checkResult ? strOf(checkResult.verdict) : undefined);
  const verdict: ReceiptChecksView["verdict"] = sawRefusal
    ? "refused"
    : rawVerdict && VERDICT_SET.has(rawVerdict)
      ? (rawVerdict as "verified" | "unverified" | "failed")
      : rows.length > 0
        ? rows.some((r) => r.status === "fail")
          ? "failed"
          : hasStrongCheck
            ? "verified"
            : "unverified"
        : null;

  // Honest caveat: never imply semantic perfection when only weak/existence checks ran,
  // and explain meta-tool-only runs when no external checks ran.
  const receiptTools = Array.isArray(receipt.toolsUsed)
    ? receipt.toolsUsed.filter((t): t is string => typeof t === "string")
    : [];
  const combinedTools =
    options?.invokedTools !== undefined ? [...receiptTools, ...options.invokedTools] : receiptTools;
  let caveat: string | undefined;
  if (rows.length === 0 && isCleanToolBackedReceipt(receipt)) {
    // The predicate holds only when `verifierVerdict` is "pass", so "kernel checks passed" is recorded fact.
    const stats = isRecord(receipt.toolCallStats) ? receipt.toolCallStats : {};
    const ok = Number(stats.ok);
    const failed = Number(stats.failed ?? 0);
    const calls = (n: number): string => `${n} tool call${n === 1 ? "" : "s"}`;
    caveat =
      `${calls(ok)} succeeded and kernel checks passed; no deterministic file or command check was configured for this conversational turn.` +
      (failed > 0 ? ` ${calls(failed)} failed.` : "");
  } else if (!hasStrongCheck && (hasWeakOrExistenceOnly || checkResultStrength === "weak" || checkResultStrength === "none")) {
    caveat =
      checkResultStrength === "weak" || hasWeakOrExistenceOnly
        ? "These checks verified file existence or command exit status only — not semantic correctness of the answer."
        : "No strong deterministic checks ran for this answer.";
  } else if (!hasStrongCheck && rows.length === 0 && isMetaToolOnlyRun(combinedTools)) {
    caveat = "Skill / meta-tool call only — no external workspace or web checks run.";
  }

  return {
    verdict,
    rows,
    ...(caveat !== undefined ? { caveat } : {}),
    uncoveredClaims,
  };
}
