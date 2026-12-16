// File: apps/cli/src/commands/eval-gate.ts
// Type-only references via inline `import()` so the benchmarks package
// stays a dev/repo-only optional import (loaded at runtime via the guarded
// dynamic import below). A static top-level import would trip the CLI
// external-deps gate, which requires a runtime dependency for any
// statically-imported workspace package — but benchmarks is private.
type BenchGateVerdict = import("@reactive-agents/benchmarks").GateVerdict;
type BenchLiftPolicy = import("@reactive-agents/benchmarks").LiftPolicy;
type RecordGateParams = import("@reactive-agents/benchmarks").RecordGateParams;
type BenchLedgerApi = Pick<
  typeof import("@reactive-agents/benchmarks"),
  "loadLedger" | "recordGateOutcome" | "saveLedger"
>;

import { readFile } from "node:fs/promises";
import { Effect } from "effect";
import {
  DEFAULT_BYO_GATE_POLICY,
  DEFAULT_LIFT_POLICY as EVAL_DEFAULT_LIFT_POLICY,
  EvalError,
  decideGateExitCode,
  evalRunsToGateReport,
  evaluateLiftGate as evaluateEvalLiftGate,
  formatGateJson,
  formatGateReceipt as formatEvalGateReceipt,
  isEvalGateReportLike,
  loadGateLedger,
  parseEvalRunJson,
  recordGateOutcome as recordEvalGateOutcome,
  saveGateLedger,
  type EvalGateLedger,
  type EvalGateReport,
  type EvalRun,
  type GateLedgerLoadError,
  type LiftPolicy as EvalLiftPolicy,
  type RecordGateOutcomeParams,
} from "@reactive-agents/eval";
import { isValidProvider, providerList, VALID_PROVIDERS, type Provider } from "../providers.js";
import { fail, info } from "../ui.js";
import { executeEvalSuiteHeadless } from "./eval.js";

const GATE_USAGE =
  "Usage:\n" +
  "  rax eval gate --baseline <EvalRun.json> --candidate <EvalRun.json> [--metric <dim>] [--min-lift <pp>] [--max-tok <pct>] [--max-regression <pp>] [--strict] [--json]\n" +
  `  rax eval gate --suite <suite.json> --baseline <EvalRun.json> [--provider ${providerList("|")}] [--agent <name>] [--strict] [--json]\n` +
  "  rax eval gate --report <Report.json> --baseline <variantId> --candidate <variantId> " +
  "[--metric <dimension>] [--min-lift <pp>] [--max-tok <pct>] [--min-tiers <n>] [--min-runs <n>] [--token-leg <raw|billed>] [--token-free-tiers <id,id>] [--strict] [--json] " +
  "[--ledger <path> --weakness <t> --hypothesis <t> --weakness-ref <id> --activations <n>]";

/**
 * Pure exit-code mapping for a gate verdict.
 * reject → 1 (CI must block); no comparable tiers, or the mechanism never
 * fired (`activations === 0`: an A/A comparison measures nothing) → 2;
 * default-on / opt-in → 0 (or 1 for non-`default-on` when `strict` is set).
 */
export function decideExitCode(
  verdict: Pick<BenchGateVerdict, "decision" | "aggregate">,
  activations?: number,
  options?: { readonly strict?: boolean },
): number {
  return decideGateExitCode(verdict, activations, options);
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
  readonly policy: BenchLiftPolicy;
  readonly verdict: BenchGateVerdict;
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

/**
 * Load the improvement ledger at `path`, append one gate outcome and save it
 * with `@reactive-agents/eval`'s writer. The load is strict: only a missing file
 * starts an empty ledger. A corrupt or wrong-shape file fails with
 * `GateLedgerLoadError` before any save, so the recorded history is never
 * overwritten (GH #359). A write failure surfaces as `EvalError`.
 */
export const recordEvalLedgerEntry = (
  path: string,
  params: RecordGateOutcomeParams,
): Effect.Effect<EvalGateLedger, GateLedgerLoadError | EvalError> =>
  Effect.gen(function* () {
    const ledger = yield* loadGateLedger(path);
    const updated = recordEvalGateOutcome(ledger, params);
    yield* saveGateLedger(path, updated);
    return updated;
  });

/**
 * Same record step through the benchmarks writer (dev/repo only). Benchmarks'
 * own `loadLedger` returns an empty ledger for bad JSON or a wrong shape, so
 * saving after it would erase the file. Eval's strict loader runs first as the
 * guard: its failure stops the step before benchmarks loads or saves anything.
 * `bench` is passed in because the benchmarks package is a guarded dynamic import.
 */
export const recordBenchLedgerEntry = (
  path: string,
  bench: BenchLedgerApi,
  params: RecordGateParams,
): Effect.Effect<{ readonly entries: ReadonlyArray<unknown> }, GateLedgerLoadError | EvalError> =>
  Effect.gen(function* () {
    yield* loadGateLedger(path);
    return yield* Effect.tryPromise({
      try: async () => {
        const updated = bench.recordGateOutcome(await bench.loadLedger(path), params);
        await bench.saveLedger(path, updated);
        return updated;
      },
      catch: (cause) =>
        new EvalError({
          message: `Failed to record to improvement ledger at ${path}: ${String(cause)}`,
          cause,
        }),
    });
  });

/**
 * Run a ledger step; on failure print the error (it names the ledger path) and
 * exit 1. A ledger failure overrides the gate verdict's exit code: the verdict
 * receipt is already printed, but the run did not record what the caller asked for.
 */
async function runLedgerStep<A>(step: Effect.Effect<A, GateLedgerLoadError | EvalError>): Promise<A> {
  const result = await Effect.runPromise(Effect.either(step));
  if (result._tag === "Left") {
    console.error(fail(result.left.message));
    process.exit(1);
  }
  return result.right;
}

function readJsonFile(path: string, label: string): Promise<unknown> {
  return readFile(path, "utf8")
    .catch(() => {
      console.error(fail(`Cannot read ${label} file: ${path}`));
      process.exit(1);
    })
    .then((text) => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        console.error(fail(`Invalid JSON in ${label} file: ${path}`));
        process.exit(1);
      }
    });
}

async function loadEvalRunFile(path: string, label: string): Promise<EvalRun> {
  const raw = await readJsonFile(path, label);
  const decoded = await Effect.runPromise(
    parseEvalRunJson(raw).pipe(Effect.either),
  );
  if (decoded._tag === "Left") {
    console.error(fail(`Invalid EvalRun JSON in ${label} file (${path}): ${decoded.left.message}`));
    process.exit(1);
  }
  return decoded.right;
}

function modelsFromUnknownReport(report: unknown): ReadonlyArray<{ readonly id: string; readonly provider: string }> {
  if (typeof report !== "object" || report === null || !("models" in report)) return [];
  const raw: unknown = (report as { readonly models?: unknown }).models;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((m: unknown) =>
    typeof m === "object" &&
    m !== null &&
    "id" in m &&
    "provider" in m &&
    typeof (m as { readonly id?: unknown }).id === "string" &&
    typeof (m as { readonly provider?: unknown }).provider === "string"
      ? [{ id: (m as { readonly id: string }).id, provider: (m as { readonly provider: string }).provider }]
      : [],
  );
}

function isBenchSessionReport(report: unknown): boolean {
  if (typeof report !== "object" || report === null) return false;
  return "sessionId" in report && typeof (report as { readonly sessionId?: unknown }).sessionId === "string";
}

export async function runEvalGate(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(GATE_USAGE);
    return;
  }

  const get = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  const has = (flag: string): boolean => args.includes(flag);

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

  const jsonOutput = has("--json");
  const strict = has("--strict");
  const reportPath = get("--report");
  const suitePath = get("--suite");
  const baseline = get("--baseline");
  const candidate = get("--candidate");

  const minLift = num("--min-lift");
  const maxTok = num("--max-tok");
  const minTiers = num("--min-tiers");
  const minRuns = num("--min-runs");
  const maxRegression = num("--max-regression");
  const activations = num("--activations");
  const metricFlag = get("--metric");
  const ledgerPath = get("--ledger");
  const extraTokenFree = (get("--token-free-tiers") ?? "").split(",").filter((t) => t.length > 0);

  const tokenLegRaw = get("--token-leg");
  let tokenLeg: EvalLiftPolicy["tokenLeg"] | undefined;
  if (tokenLegRaw === "raw" || tokenLegRaw === "billed") {
    tokenLeg = tokenLegRaw;
  } else if (tokenLegRaw !== undefined) {
    console.error(fail(`--token-leg must be "raw" or "billed", got "${tokenLegRaw}"`));
    process.exit(1);
  }

  // ── Mode 1 & 2: BYO EvalRun files or live --suite + --baseline ─────────────
  if (!reportPath) {
    if (!baseline || (!candidate && !suitePath)) {
      console.error(fail(GATE_USAGE));
      process.exit(1);
    }

    const baselineRun = await loadEvalRunFile(baseline, "baseline");
    let candidateRun: EvalRun;

    if (suitePath) {
      const providerRaw = get("--provider") ?? "test";
      if (!isValidProvider(providerRaw)) {
        console.error(
          fail(`Invalid provider: ${providerRaw}. Valid options: ${VALID_PROVIDERS.join(", ")}`),
        );
        process.exit(1);
      }
      const provider: Provider = providerRaw;
      const agentConfig = get("--agent") ?? "candidate";
      try {
        candidateRun = await executeEvalSuiteHeadless({
          suitePath,
          provider,
          agentConfig,
        });
      } catch (err) {
        console.error(fail(`Failed to run suite ${suitePath}: ${String(err)}`));
        process.exit(1);
      }
    } else {
      candidateRun = await loadEvalRunFile(candidate!, "candidate");
    }

    const sameName = baselineRun.agentConfig === candidateRun.agentConfig;
    const baseVariantId = sameName ? "baseline" : baselineRun.agentConfig;
    const candVariantId = sameName ? "candidate" : candidateRun.agentConfig;

    const unifiedReport = evalRunsToGateReport([baselineRun, candidateRun], {
      resolveVariantId: (run) => (run === baselineRun ? baseVariantId : candVariantId),
    });

    const policy: EvalLiftPolicy = {
      ...DEFAULT_BYO_GATE_POLICY,
      ...(metricFlag !== undefined ? { metric: metricFlag } : {}),
      ...(minLift !== undefined ? { minLiftPp: minLift } : {}),
      ...(maxTok !== undefined ? { maxTokenOverheadPct: maxTok } : {}),
      ...(minTiers !== undefined ? { minTiers } : {}),
      ...(minRuns !== undefined ? { minRuns } : {}),
      ...(maxRegression !== undefined ? { maxRegressionPp: maxRegression } : {}),
      ...(tokenLeg !== undefined ? { tokenLeg } : {}),
    };

    const tokenFreeSet = new Set(extraTokenFree);
    const verdict = evaluateEvalLiftGate(
      unifiedReport,
      baseVariantId,
      candVariantId,
      policy,
      { isTokenFreeTier: (tier) => tokenFreeSet.has(tier) },
    );

    const exitCode = decideExitCode(verdict, activations, { strict });
    if (jsonOutput) {
      console.log(formatGateJson(verdict, policy, exitCode));
    } else {
      console.log(formatEvalGateReceipt(verdict, policy));
      if (verdict.aggregate.tiersCovered === 0) {
        console.error(
          info(`No comparable cases for "${baseVariantId}" vs "${candVariantId}".`),
        );
      }
      if (activations === 0) {
        console.error(
          info("VOID: the mechanism fired in 0 candidate runs (A/A comparison); the decision is not evidence."),
        );
      }
    }

    if (ledgerPath) {
      const updated = await runLedgerStep(
        recordEvalLedgerEntry(ledgerPath, {
          id: crypto.randomUUID(),
          createdAt: new Date().toISOString(),
          weakness: get("--weakness") ?? `${candVariantId} vs ${baseVariantId}`,
          weaknessRef: get("--weakness-ref"),
          hypothesis: get("--hypothesis") ?? candVariantId,
          metric: policy.metric,
          verdict,
          activations,
          tokenLeg: policy.tokenLeg,
        }),
      );
      if (!jsonOutput) {
        console.log(info(`Recorded to improvement ledger: ${ledgerPath} (${updated.entries.length} entries)`));
      }
    }

    process.exit(exitCode);
  }

  // ── Mode 3: Unified --report JSON (SessionReport OR EvalGateReport) ────────
  if (!baseline || !candidate) {
    console.error(fail(GATE_USAGE));
    process.exit(1);
  }

  const report = await readJsonFile(reportPath, "report");

  // Prefer the full benchmarks lift-gate when running inside the repo on a
  // SessionReport (preserves long-horizon class routing, Fisher/McNemar exact
  // reads, pass^8, and run-status regression guard). Fall back cleanly to
  // `@reactive-agents/eval`'s C4 gate on npm installs or BYO EvalGateReports.
  let benchmarks: typeof import("@reactive-agents/benchmarks") | undefined;
  if (isBenchSessionReport(report) && maxRegression === undefined && minRuns === undefined) {
    try {
      benchmarks = await import("@reactive-agents/benchmarks");
    } catch {
      benchmarks = undefined;
    }
  }

  if (benchmarks !== undefined) {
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

    const policy: BenchLiftPolicy = {
      ...DEFAULT_LIFT_POLICY,
      ...(metricFlag ? { metric: metricFlag as BenchLiftPolicy["metric"] } : {}),
      ...(minLift !== undefined ? { minLiftPp: minLift } : {}),
      ...(maxTok !== undefined ? { maxTokenOverheadPct: maxTok } : {}),
      ...(minTiers !== undefined ? { minTiers } : {}),
      ...(tokenLeg !== undefined ? { tokenLeg } : {}),
    };

    const options = gateOptionsFor(modelsOfReport(report), extraTokenFree);
    const verdict = evaluateLiftGate(report as Parameters<typeof evaluateLiftGate>[0], baseline, candidate, policy, options);
    const exitCode = decideExitCode(verdict, activations, { strict });

    if (jsonOutput) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: 1,
            passed: exitCode === 0,
            exitCode,
            verdict,
            policy,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(formatGateReceipt(verdict, policy));
      if (verdict.aggregate.tiersCovered === 0) {
        console.error(
          info(`No comparable tiers for "${baseline}" vs "${candidate}" — check the variant ids exist in the report.`),
        );
      }
      if (activations === 0) {
        console.error(
          info("VOID: the mechanism fired in 0 candidate runs (A/A comparison); the decision is not evidence."),
        );
      }
    }

    if (ledgerPath) {
      const updated = await runLedgerStep(
        recordBenchLedgerEntry(
          ledgerPath,
          { loadLedger, recordGateOutcome, saveLedger },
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
        ),
      );
      if (!jsonOutput) {
        console.log(info(`Recorded to improvement ledger: ${ledgerPath} (${updated.entries.length} entries)`));
      }
    }

    process.exit(exitCode);
  }

  // Unified C4 path via `@reactive-agents/eval` (works from any npm install)
  if (!isEvalGateReportLike(report)) {
    console.error(
      fail(`Report file ${reportPath} is missing a valid "taskReports" array (expected EvalGateReport or SessionReport JSON).`),
    );
    process.exit(1);
  }

  const evalReport = report as EvalGateReport;
  const models = modelsFromUnknownReport(report);
  const tokenFreeSet = new Set([
    ...models.filter((m) => m.provider === "ollama").map((m) => m.id),
    ...extraTokenFree,
  ]);
  const policy: EvalLiftPolicy = {
    ...EVAL_DEFAULT_LIFT_POLICY,
    ...(metricFlag !== undefined ? { metric: metricFlag } : {}),
    ...(minLift !== undefined ? { minLiftPp: minLift } : {}),
    ...(maxTok !== undefined ? { maxTokenOverheadPct: maxTok } : {}),
    ...(minTiers !== undefined ? { minTiers } : {}),
    ...(minRuns !== undefined ? { minRuns } : {}),
    ...(maxRegression !== undefined ? { maxRegressionPp: maxRegression } : {}),
    ...(tokenLeg !== undefined ? { tokenLeg } : {}),
  };

  const verdict = evaluateEvalLiftGate(evalReport, baseline, candidate, policy, {
    isTokenFreeTier: (tier) => tokenFreeSet.has(tier),
  });
  const exitCode = decideExitCode(verdict, activations, { strict });

  if (jsonOutput) {
    console.log(formatGateJson(verdict, policy, exitCode));
  } else {
    console.log(formatEvalGateReceipt(verdict, policy));
    if (verdict.aggregate.tiersCovered === 0) {
      console.error(
        info(`No comparable tiers for "${baseline}" vs "${candidate}" — check the variant ids exist in the report.`),
      );
    }
    if (activations === 0) {
      console.error(
        info("VOID: the mechanism fired in 0 candidate runs (A/A comparison); the decision is not evidence."),
      );
    }
  }

  if (ledgerPath) {
    const updated = await runLedgerStep(
      recordEvalLedgerEntry(ledgerPath, {
        id: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
        weakness: get("--weakness") ?? `${candidate} vs ${baseline}`,
        weaknessRef: get("--weakness-ref"),
        hypothesis: get("--hypothesis") ?? candidate,
        metric: policy.metric,
        verdict,
        activations,
        tokenLeg: policy.tokenLeg,
      }),
    );
    if (!jsonOutput) {
      console.log(info(`Recorded to improvement ledger: ${ledgerPath} (${updated.entries.length} entries)`));
    }
  }

  process.exit(exitCode);
}
