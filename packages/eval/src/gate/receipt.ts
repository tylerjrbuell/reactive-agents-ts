import {
  DEFAULT_LIFT_POLICY,
  scoredTokenOverheadPct,
  type GateVerdict,
  type LearningEvidence,
  type LearningSplitRead,
  type LiftPolicy,
  type TierEvidence,
} from "./types.js";

function fmtPct(n: number): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;
}

function tierRow(t: TierEvidence, policy: LiftPolicy): string {
  const verdict = t.inconclusive
    ? "INCONCLUSIVE"
    : t.regresses
      ? "REGRESS"
      : t.underpowered
        ? "UNDERPOWERED"
        : t.passes
          ? "PASS"
          : "BELOW";
  const base = (t.baselineMetric * 100).toFixed(1);
  const cand = (t.candidateMetric * 100).toFixed(1);
  const lift = `${t.liftPp >= 0 ? "+" : ""}${t.liftPp.toFixed(1)}pp`;
  const tok = fmtPct(scoredTokenOverheadPct(t, policy));
  const row = `  ${t.tier.padEnd(18)} ${base.padStart(6)}  ${cand.padStart(6)}  ${lift.padStart(8)}  ${tok.padStart(8)}  ${verdict}`;
  const tokLine =
    `    · tokens raw ${fmtPct(t.tokenOverheadPct)} | billed ${fmtPct(t.billedTokenOverheadPct)}` +
    ` (scored: ${policy.tokenLeg}) | billed x${t.billedTokenRatio.toFixed(2)}/run | cacheHit ${(t.cacheHitRate * 100).toFixed(1)}%`;
  const lines = [row, tokLine];

  if (t.perTask.length > 1) {
    for (const p of t.perTask) {
      const d = `${p.dPp >= 0 ? "+" : ""}${p.dPp.toFixed(1)}pp`;
      lines.push(`    · ${p.taskId.slice(0, 24).padEnd(24)} ${d.padStart(8)} ± ${p.sePp.toFixed(1)}pp`);
    }
  }
  if (t.unpairedTaskIds.length > 0) {
    lines.push(`    · unpaired (excluded from estimate): ${t.unpairedTaskIds.join(", ")}`);
  }
  return lines.join("\n");
}

/**
 * Render a human-readable lift-gate receipt table matching the canonical
 * C4 receipt format. A LEARNING EVIDENCE section follows DECISION only when the
 * verdict carries `learningEvidence`.
 *
 * @param verdict - Gate verdict from `evaluateLiftGate`
 * @param policy - Policy the verdict was scored under
 * @returns Multi-line human-readable receipt
 */
export function formatGateReceipt(
  verdict: GateVerdict,
  policy: LiftPolicy = DEFAULT_LIFT_POLICY,
): string {
  const header = `LIFT GATE · ${verdict.candidateVariantId} vs ${verdict.baselineVariantId} · metric=${policy.metric}`;
  const cols = `  ${"tier".padEnd(18)} ${"base".padStart(6)}  ${"cand".padStart(6)}  ${"lift".padStart(8)}  ${"tok".padStart(8)}  verdict`;
  const rows = verdict.perTier.map((t) => tierRow(t, policy)).join("\n");
  const agg =
    `  AGGREGATE  ${verdict.aggregate.liftPp.toFixed(1)}pp · ` +
    `${scoredTokenOverheadPct(verdict.aggregate, policy).toFixed(1)}% ${policy.tokenLeg} tok · ` +
    `tiers=${verdict.aggregate.tiersCovered}` +
    (verdict.partial ? " · PARTIAL" : "");
  const decision = `  DECISION: ${verdict.decision.toUpperCase()} — ${verdict.rationale}`;
  const learning =
    verdict.learningEvidence !== undefined ? formatLearningEvidence(verdict.learningEvidence) : [];
  return [header, cols, ...(rows.length > 0 ? [rows] : []), agg, decision, ...learning].join("\n");
}

function signedPp(n: number): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(1)}pp`;
}

function learningReadRow(label: string, read: LearningSplitRead): string {
  const head = `    ${label.padEnd(21)} `;
  if (!read.measured || read.liftPp === null || read.stdErrPp === null) {
    return `${head}not measured (${read.notMeasuredReason ?? "no reason recorded"})`;
  }
  const lift = `${signedPp(read.liftPp)} ± ${read.stdErrPp.toFixed(1)}`;
  const matched = read.matchedLiftPp === null ? "matched n/a" : `matched ${signedPp(read.matchedLiftPp)}`;
  const share =
    read.matchedSharePct === null
      ? `share n/a (${read.matchedShareReason ?? "no reason recorded"})`
      : `share ${read.matchedSharePct.toFixed(0)}%`;
  const learning =
    read.learningAttributablePp === null
      ? "learning n/a"
      : `learning ${signedPp(read.learningAttributablePp)}`;
  // `undefined` covers reads decoded from ledger entries written before the field existed.
  const billed =
    read.billedTokenOverheadPct === null || read.billedTokenOverheadPct === undefined
      ? "billed n/a"
      : `billed ${fmtPct(read.billedTokenOverheadPct)}`;
  return `${head}${lift.padEnd(17)} ${matched.padEnd(16)} ${share.padEnd(10)}   ${learning.padEnd(16)}  ${billed}`;
}

/**
 * Render the LEARNING EVIDENCE receipt section: target repair, related-failure
 * transfer and held-out net change against the matched arm. Shared by the eval
 * gate receipt and the benchmarks receipt so both print the same block.
 *
 * @param evidence - Learning evidence from `evaluateLearningEvidence`
 * @returns Receipt lines (indented, no trailing newline)
 */
export function formatLearningEvidence(evidence: LearningEvidence): string[] {
  const state = evidence.complete
    ? "complete"
    : `INCOMPLETE (missing: ${evidence.missing.join(", ")})`;
  const arm = evidence.matchedArm;
  const billed = arm.billedTokenRatio === null ? "n/a" : `x${arm.billedTokenRatio.toFixed(2)}`;
  return [
    `  LEARNING EVIDENCE · ${state} · source=${evidence.source ?? "undeclared"}`,
    learningReadRow("target repair", evidence.targetRepair),
    learningReadRow("related transfer", evidence.relatedTransfer),
    learningReadRow("held-out net change", evidence.heldOutNetChange),
    `    matched arm: ${arm.variantId ?? "none"} · budget matched ${arm.budgetMatched ? "yes" : "no"} · billed ${billed}`,
    "    No lift claim: this block reads evidence; the DECISION above is unchanged.",
  ];
}

/**
 * Render a structured JSON payload for CI and programmatic consumers of
 * `rax eval gate --json`.
 *
 * @param verdict - Gate verdict from `evaluateLiftGate`
 * @param policy - Policy the verdict was scored under
 * @param exitCode - Resolved exit code (`0` = pass, non-zero = fail/incomparable)
 * @returns Pretty-printed JSON string
 */
export function formatGateJson(
  verdict: GateVerdict,
  policy: LiftPolicy,
  exitCode: number,
): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      passed: exitCode === 0,
      exitCode,
      verdict,
      policy,
    },
    null,
    2,
  );
}
