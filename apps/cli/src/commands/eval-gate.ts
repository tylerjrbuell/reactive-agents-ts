// File: apps/cli/src/commands/eval-gate.ts
// Type-only references via inline `import()` so the benchmarks package
// stays a dev/repo-only optional import (loaded at runtime via the guarded
// dynamic import below). A static top-level import would trip the CLI
// external-deps gate, which requires a runtime dependency for any
// statically-imported workspace package — but benchmarks is private.
type GateVerdict = import("@reactive-agents/benchmarks").GateVerdict;
type LiftPolicy = import("@reactive-agents/benchmarks").LiftPolicy;
type RecordGateParams = import("@reactive-agents/benchmarks").RecordGateParams;
import { readFile } from "node:fs/promises";
import { fail, info } from "../ui.js";

const GATE_USAGE =
  "Usage: rax eval gate --report <SessionReport.json> --baseline <variantId> --candidate <variantId> " +
  "[--metric <dimension>] [--min-lift <pp>] [--max-tok <pct>] [--min-tiers <n>] [--token-leg <raw|billed>] [--token-free-tiers <id,id>] " +
  "[--ledger <path> --weakness <t> --hypothesis <t> --weakness-ref <id> --activations <n>]";

/**
 * Pure exit-code mapping for a gate verdict.
 * reject → 1 (CI must block); no comparable tiers, or the mechanism never
 * fired (`activations === 0`: an A/A comparison measures nothing) → 2;
 * default-on / opt-in → 0.
 */
export function decideExitCode(verdict: GateVerdict, activations?: number): number {
  if (verdict.aggregate.tiersCovered === 0 || activations === 0) return 2;
  if (verdict.decision === "reject") return 1;
  return 0;
}

/**
 * Ledger params for one gate run. The entry records the overhead on the token
 * leg the verdict was scored under (`policy.tokenLeg`), so `--token-leg raw
 * --ledger` books the raw figure, not the billed default.
 */
export function gateLedgerParams(p: {
  readonly id: string;
  readonly createdAt: string;
  readonly weakness: string;
  readonly weaknessRef?: string;
  readonly hypothesis: string;
  readonly policy: LiftPolicy;
  readonly verdict: GateVerdict;
  readonly activations?: number;
}): RecordGateParams {
  return {
    id: p.id,
    createdAt: p.createdAt,
    weakness: p.weakness,
    ...(p.weaknessRef ? { weaknessRef: p.weaknessRef } : {}),
    hypothesis: p.hypothesis,
    metric: p.policy.metric,
    verdict: p.verdict,
    ...(p.activations !== undefined ? { activations: p.activations } : {}),
    tokenLeg: p.policy.tokenLeg,
  };
}

export async function runEvalGate(args: string[]): Promise<void> {
  const get = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };

  const num = (flag: string): number | undefined => {
    const raw = get(flag);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (Number.isNaN(n)) {
      console.error(fail(`${flag} must be a number, got "${raw}"`));
      process.exit(1);
    }
    return n;
  };

  const reportPath = get("--report");
  const baseline = get("--baseline");
  const candidate = get("--candidate");
  if (!reportPath || !baseline || !candidate) {
    console.error(fail(GATE_USAGE));
    process.exit(1);
  }

  let benchmarks: typeof import("@reactive-agents/benchmarks");
  try {
    benchmarks = await import("@reactive-agents/benchmarks");
  } catch {
    console.error(
      fail(
        "rax eval gate requires @reactive-agents/benchmarks, which is only available inside the reactive-agents-ts repo.",
      ),
    );
    process.exit(1);
  }
  const {
    evaluateLiftGate,
    formatGateReceipt,
    DEFAULT_LIFT_POLICY,
    recordGateOutcome,
    loadLedger,
    saveLedger,
    gateOptionsFor,
    modelsOfReport,
  } = benchmarks;

  let reportText: string;
  try {
    reportText = await readFile(reportPath, "utf8");
  } catch {
    console.error(fail(`Cannot read report file: ${reportPath}`));
    process.exit(1);
  }

  let report: unknown;
  try {
    report = JSON.parse(reportText);
  } catch {
    console.error(fail(`Invalid JSON in report file: ${reportPath}`));
    process.exit(1);
  }

  const minLift = num("--min-lift");
  const maxTok = num("--max-tok");
  const minTiers = num("--min-tiers");
  const activations = num("--activations");
  // `--token-leg raw` re-scores an archived report under the pre-2026-08-24
  // rule that was in force when it was produced (LiftPolicy.tokenLeg). Without
  // a way to select the leg the "raw" option existed only in the type.
  const tokenLegRaw = get("--token-leg");
  let tokenLeg: LiftPolicy["tokenLeg"] | undefined;
  if (tokenLegRaw === "raw" || tokenLegRaw === "billed") {
    tokenLeg = tokenLegRaw;
  } else if (tokenLegRaw !== undefined) {
    console.error(fail(`--token-leg must be "raw" or "billed", got "${tokenLegRaw}"`));
    process.exit(1);
  }
  const policy: LiftPolicy = {
    ...DEFAULT_LIFT_POLICY,
    ...(get("--metric") ? { metric: get("--metric") as LiftPolicy["metric"] } : {}),
    ...(minLift !== undefined ? { minLiftPp: minLift } : {}),
    ...(maxTok !== undefined ? { maxTokenOverheadPct: maxTok } : {}),
    ...(minTiers !== undefined ? { minTiers } : {}),
    ...(tokenLeg !== undefined ? { tokenLeg } : {}),
  };

  // evaluateLiftGate is pure; report shape is the SessionReport written by `rax bench --output`.
  // Same options the in-bench `--gate` uses (long-horizon class routing +
  // token-free local tiers), so one report gets one verdict from either entry
  // point (audit 01 D7). Tier providers come from the report's `models`;
  // `--token-free-tiers a,b` covers archived reports that predate that field.
  const extraTokenFree = (get("--token-free-tiers") ?? "").split(",").filter((t) => t.length > 0);
  const options = gateOptionsFor(modelsOfReport(report), extraTokenFree);
  const verdict = evaluateLiftGate(report as Parameters<typeof evaluateLiftGate>[0], baseline, candidate, policy, options);
  // Pass the policy the verdict was ACTUALLY evaluated under — formatGateReceipt
  // otherwise falls back to DEFAULT_LIFT_POLICY for its display text and would
  // print "(scored: billed)" on a receipt scored under `--token-leg raw`.
  console.log(formatGateReceipt(verdict, policy));
  if (verdict.aggregate.tiersCovered === 0) {
    console.error(
      info(`No comparable tiers for "${baseline}" vs "${candidate}" — check the variant ids exist in the report.`),
    );
  }
  if (activations === 0) {
    console.error(info("VOID: the mechanism fired in 0 candidate runs (A/A comparison); the decision is not evidence."));
  }
  const ledgerPath = get("--ledger");
  if (ledgerPath) {
    const ledger = await loadLedger(ledgerPath);
    const updated = recordGateOutcome(
      ledger,
      gateLedgerParams({
        id: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
        weakness: get("--weakness") ?? `${candidate} vs ${baseline}`,
        weaknessRef: get("--weakness-ref"),
        hypothesis: get("--hypothesis") ?? candidate,
        policy,
        verdict,
        activations,
      }),
    );
    await saveLedger(ledgerPath, updated);
    console.log(info(`Recorded to improvement ledger: ${ledgerPath} (${updated.entries.length} entries)`));
  }
  process.exit(decideExitCode(verdict, activations));
}
