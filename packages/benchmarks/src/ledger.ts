// File: src/ledger.ts
// ImprovementLedger (L4) — the dogfood improvement chain:
//   weakness → hypothesis → verdict → regression-baseline.
//
// The single committed record of the harness-improvement loop
// (`wiki/Research/Harness-Reports/improvement-ledger.json`). Two writers:
//   - `rax eval gate --ledger` → a lift-gate verdict (recordGateOutcome);
//   - `src/gate/adaptive-cli.ts --ledger` → an adaptive lift-gate verdict
//     (recordGateOutcome, `mode: "adaptive"`);
//   - `src/h3/verdict.ts --ledger` → a targeted attribution verdict
//     (recordAttributionOutcome): did the targeted harness reason drop?
// Pure core (record* / formatLedger) takes `id` + `createdAt` as inputs so it
// stays deterministic; load/save are the only fs functions.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DEFAULT_LIFT_POLICY,
  scoredTokenOverheadPct,
  type GateDecision,
  type GateVerdict,
  type LiftPolicy,
} from "./gate/types.js";
import type { AdaptiveGateDecision, AdaptiveGateVerdict } from "./gate/adaptive.js";

export const LEDGER_VERSION = 1;

/** `baseline`: a measurement that sets the new before-point; nothing was adopted or rejected. */
/**
 * `void`: the mechanism never ran in the candidate arm, so the comparison was
 * A/A and its decision is not evidence either way. `inert`: a targeted fix
 * that changed nothing creditable (never fired), or an adaptive mechanism that
 * activated on no tier. Neither reads as harm.
 * `narrow-predicate`: an adaptive mechanism harmed on some tier where it
 * activated; its activation predicate must exclude those cells before it can
 * ship default-on (decision 2026-12-02, rule 4). Not a rejection of the mechanism.
 */
export type ImprovementStatus =
  | "adopted"
  | "opt-in"
  | "rejected"
  | "baseline"
  | "void"
  | "inert"
  | "narrow-predicate";

export interface RegressionBaseline {
  readonly metric: string;
  readonly baselineVariantId: string;
  readonly candidateVariantId: string;
  readonly liftPp: number;
  readonly tokenOverheadPct: number;
  readonly tiersCovered: number;
  readonly pinnedAt: string;
}

/**
 * Verdict of a targeted attribution rerun (`src/h3/verdict.ts`): did the
 * targeted harness-attributable reason drop, with no new harness reason?
 * - `fixed`: target 0 after, no other harness reason rose.
 * - `improved`: target dropped (not to 0), no other harness reason rose.
 * - `shifted`: target dropped, but another harness reason rose (the runs now
 *   fail later, on a different harness defect). Not a success.
 * - `no-change`: target did not drop.
 * - `regressed`: target rose, or the pooled pass rate dropped resolvably.
 */
/**
 * `inert`: the mechanism under test fired in none of the after-runs, so any
 * pass-rate or reason delta cannot be credited to it.
 * `baseline`: a baseline refresh (`verdict.ts --baseline`): the after-arm is the
 * new before-point, not a fix under test, so it is never adopted or rejected.
 * `removed`: a fix declared as a removal (`verdict.ts --removal`) held the pass
 * rate within noise, raised no harness reason, and got smaller (billed tokens
 * or lines down). Recorded `adopted`: same or better with less.
 * `unattributed-change`: the target reason dropped (it would read fixed or
 * improved), but no (tier, task) cell where it dropped had an after-run in
 * which the mechanism under test fired, or no mechanism was named. The drop
 * happened elsewhere, so it is not credited to the fix. Recorded `inert`.
 */
export type AttributionDecision =
  | "fixed"
  | "improved"
  | "shifted"
  | "no-change"
  | "regressed"
  | "inert"
  | "baseline"
  | "removed"
  | "unattributed-change";

/** Evidence behind an {@link AttributionDecision} entry. */
export interface AttributionEvidence {
  /** The targeted attribution reason, e.g. `harness:tool-call-dropped`. */
  readonly reason: string;
  /** Runs carrying `reason` before / after, over the same targeted cells. */
  readonly before: number;
  readonly after: number;
  /** Other `harness:*` reasons whose count rose. Non-empty ⇒ not `fixed`/`improved`. */
  readonly newHarnessReasons: readonly string[];
  /** True iff the pooled pass-rate change has disjoint 95% Wilson intervals. */
  readonly passRateResolvable: boolean;
  /** Targeted cells, `tier|taskId`. */
  readonly cells: readonly string[];
}

export interface ImprovementEntry {
  readonly id: string;
  readonly createdAt: string;
  readonly weakness: string;
  /** Free-form cross-reference (issue id, failure-mode id, attribution reason). */
  readonly weaknessRef?: string;
  readonly hypothesis: string;
  readonly baselineVariantId: string;
  readonly candidateVariantId: string;
  readonly decision: GateDecision | AttributionDecision | AdaptiveGateDecision;
  /** Gate entries: lift on the gate metric. Attribution entries: pooled pass-rate delta. */
  readonly liftPp: number;
  /** Gate entries: scored token overhead. Attribution entries: mean billed-token delta (0 when unbilled). */
  readonly tokenOverheadPct: number;
  readonly rationale: string;
  readonly regressionBaseline?: RegressionBaseline;
  /** Present only on attribution entries. */
  readonly attribution?: AttributionEvidence;
  readonly status: ImprovementStatus;
}

export interface ImprovementLedger {
  readonly version: number;
  readonly entries: readonly ImprovementEntry[];
}

export interface RecordGateParams {
  readonly id: string;
  readonly createdAt: string;
  readonly weakness: string;
  readonly weaknessRef?: string;
  readonly hypothesis: string;
  readonly metric: string;
  /** A whole-run gate verdict, or an adaptive one (`gate/adaptive.ts`, `mode: "adaptive"`). */
  readonly verdict: GateVerdict | AdaptiveGateVerdict;
  /**
   * How many candidate runs the mechanism under test actually acted in (e.g.
   * its guard events in traces). `0` books the entry `void` whatever the gate
   * decided: an A/A comparison false-rejects often at H3 sample sizes.
   * Omitted = unknown (the gate decision stands).
   */
  readonly activations?: number;
  /**
   * The token leg the verdict was scored on (`LiftPolicy.tokenLeg`). The entry
   * records THAT overhead, so it agrees with the rationale. Omitted = the
   * default policy's leg (billed). Recording raw here while the gate scored
   * billed hid a +81% paid-tier cost as +31.5% (2026-12-01 re-gate).
   */
  readonly tokenLeg?: LiftPolicy["tokenLeg"];
}

export function emptyLedger(): ImprovementLedger {
  return { version: LEDGER_VERSION, entries: [] };
}

/**
 * Ledger status of a gate decision. Adaptive: `default-on-adaptive` is adopted,
 * `narrow-predicate` keeps its own status, `inert` (no tier activated) is inert.
 */
function statusFor(decision: GateDecision | AdaptiveGateDecision): ImprovementStatus {
  switch (decision) {
    case "default-on":
    case "default-on-adaptive":
      return "adopted";
    case "opt-in":
      return "opt-in";
    case "narrow-predicate":
      return "narrow-predicate";
    case "inert":
      return "inert";
    case "reject":
    case "underpowered":
      return "rejected";
  }
}

export function recordGateOutcome(
  ledger: ImprovementLedger,
  p: RecordGateParams,
): ImprovementLedger {
  const decision = p.verdict.decision;
  const agg = p.verdict.aggregate;
  const isVoid = p.activations === 0;
  // Pin a regression-baseline only for a real positive lift worth protecting.
  const pin =
    !isVoid && decision !== "reject" && decision !== "narrow-predicate" && decision !== "inert" && agg.liftPp > 0;
  const tokenOverheadPct = scoredTokenOverheadPct(agg, {
    ...DEFAULT_LIFT_POLICY,
    tokenLeg: p.tokenLeg ?? DEFAULT_LIFT_POLICY.tokenLeg,
  });
  const entry: ImprovementEntry = {
    id: p.id,
    createdAt: p.createdAt,
    weakness: p.weakness,
    ...(p.weaknessRef ? { weaknessRef: p.weaknessRef } : {}),
    hypothesis: p.hypothesis,
    baselineVariantId: p.verdict.baselineVariantId,
    candidateVariantId: p.verdict.candidateVariantId,
    decision,
    liftPp: agg.liftPp,
    tokenOverheadPct,
    rationale: isVoid
      ? `VOID: the mechanism fired in 0 candidate runs (A/A comparison). Gate said: ${p.verdict.rationale}`
      : p.verdict.rationale,
    ...(pin
      ? {
          regressionBaseline: {
            metric: p.metric,
            baselineVariantId: p.verdict.baselineVariantId,
            candidateVariantId: p.verdict.candidateVariantId,
            liftPp: agg.liftPp,
            tokenOverheadPct,
            tiersCovered: agg.tiersCovered,
            pinnedAt: p.createdAt,
          },
        }
      : {}),
    status: isVoid ? "void" : statusFor(decision),
  };
  return { version: ledger.version, entries: [...ledger.entries, entry] };
}

/** Input to {@link recordAttributionOutcome}. */
export interface RecordAttributionParams {
  readonly id: string;
  readonly createdAt: string;
  readonly weakness: string;
  readonly hypothesis: string;
  /** Harness variant both arms ran (H3: `ra-default`). */
  readonly variantId: string;
  readonly decision: AttributionDecision;
  readonly passRateDeltaPp: number;
  readonly tokenDeltaPct: number | null;
  readonly rationale: string;
  readonly attribution: AttributionEvidence;
}

/**
 * Append a targeted attribution verdict. `fixed` / `improved` / `removed` record as
 * `adopted` (the fix stays on the path it targeted); `shifted` / `no-change` /
 * `regressed` as `rejected`; `inert` (never fired) and `unattributed-change`
 * (fired, but not where the reason dropped) as `inert`, not as harm.
 * Promotion to default-on still needs the full H3 + lift gate.
 */
export function recordAttributionOutcome(
  ledger: ImprovementLedger,
  p: RecordAttributionParams,
): ImprovementLedger {
  const entry: ImprovementEntry = {
    id: p.id,
    createdAt: p.createdAt,
    weakness: p.weakness,
    weaknessRef: p.attribution.reason,
    hypothesis: p.hypothesis,
    baselineVariantId: `before:${p.variantId}`,
    candidateVariantId: `after:${p.variantId}`,
    decision: p.decision,
    liftPp: p.passRateDeltaPp,
    tokenOverheadPct: p.tokenDeltaPct ?? 0,
    rationale: p.rationale,
    attribution: p.attribution,
    status:
      p.decision === "baseline"
        ? "baseline"
        : p.decision === "fixed" || p.decision === "improved" || p.decision === "removed"
          ? "adopted"
          : p.decision === "inert" || p.decision === "unattributed-change"
            ? "inert"
            : "rejected",
  };
  return { version: ledger.version, entries: [...ledger.entries, entry] };
}

export function formatLedger(ledger: ImprovementLedger): string {
  if (ledger.entries.length === 0) return "Improvement ledger: no entries.";
  const header = `Improvement ledger · ${ledger.entries.length} entr${ledger.entries.length === 1 ? "y" : "ies"}`;
  const rows = ledger.entries.map((e) => {
    const lift = `${e.liftPp >= 0 ? "+" : ""}${e.liftPp.toFixed(1)}pp`;
    const pin = e.regressionBaseline ? " [baseline pinned]" : "";
    return `  ${e.status.padEnd(8)} ${e.candidateVariantId} vs ${e.baselineVariantId}  ${lift}  — ${e.weakness}${pin}`;
  });
  return [header, ...rows].join("\n");
}

export async function loadLedger(path: string): Promise<ImprovementLedger> {
  try {
    const text = await readFile(path, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as { version?: unknown }).version !== "number" ||
      !Array.isArray((parsed as { entries?: unknown }).entries)
    ) {
      return emptyLedger();
    }
    return parsed as ImprovementLedger;
  } catch {
    return emptyLedger();
  }
}

export async function saveLedger(path: string, ledger: ImprovementLedger): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(ledger, null, 2), "utf8");
}
