import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Effect, Schema } from "effect";
import { EvalError } from "../errors/errors.js";
import {
  DEFAULT_LIFT_POLICY,
  GateDecisionSchema,
  scoredTokenOverheadPct,
  type GateDecision,
  type GateVerdict,
  type TokenLeg,
} from "./types.js";

// ─── Unified Improvement Ledger Schemas ───────────────────────────────────────

export const GATE_LEDGER_VERSION = 1;

export const ImprovementStatusSchema = Schema.Literal(
  "adopted",
  "opt-in",
  "rejected",
  "baseline",
  "void",
  "inert",
  "narrow-predicate",
);
export type ImprovementStatus = typeof ImprovementStatusSchema.Type;

export const RegressionBaselineSchema = Schema.Struct({
  metric: Schema.String,
  baselineVariantId: Schema.String,
  candidateVariantId: Schema.String,
  liftPp: Schema.Number,
  tokenOverheadPct: Schema.Number,
  tiersCovered: Schema.Number,
  pinnedAt: Schema.String,
});
export type RegressionBaseline = typeof RegressionBaselineSchema.Type;

export const ImprovementEntrySchema = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  weakness: Schema.String,
  weaknessRef: Schema.optional(Schema.String),
  hypothesis: Schema.String,
  baselineVariantId: Schema.String,
  candidateVariantId: Schema.String,
  decision: Schema.Union(GateDecisionSchema, Schema.String),
  liftPp: Schema.Number,
  tokenOverheadPct: Schema.Number,
  rationale: Schema.String,
  regressionBaseline: Schema.optional(RegressionBaselineSchema),
  status: ImprovementStatusSchema,
});
export type ImprovementEntry = typeof ImprovementEntrySchema.Type;

export const EvalGateLedgerSchema = Schema.Struct({
  version: Schema.Number,
  entries: Schema.Array(ImprovementEntrySchema),
});

/** Persistent improvement ledger matching the canonical `improvement-ledger.json` shape. */
export type EvalGateLedger = typeof EvalGateLedgerSchema.Type;

/** Parameters to append one gate verdict to an `EvalGateLedger`. */
export interface RecordGateOutcomeParams {
  readonly id: string;
  readonly createdAt: string;
  readonly weakness: string;
  readonly weaknessRef?: string;
  readonly hypothesis: string;
  readonly metric: string;
  readonly verdict: Pick<
    GateVerdict,
    "decision" | "aggregate" | "rationale" | "baselineVariantId" | "candidateVariantId"
  >;
  readonly activations?: number;
  readonly tokenLeg?: TokenLeg;
}

// ─── Pure Ledger Operations ───────────────────────────────────────────────────

/** Create an empty improvement ledger at version 1. */
export function emptyGateLedger(): EvalGateLedger {
  return { version: GATE_LEDGER_VERSION, entries: [] };
}

function statusForDecision(decision: GateDecision): ImprovementStatus {
  switch (decision) {
    case "default-on":
      return "adopted";
    case "opt-in":
      return "opt-in";
    case "reject":
    case "underpowered":
      return "rejected";
  }
}

/**
 * Append a gate verdict to an improvement ledger, returning a new ledger without
 * mutating the input. Zero activations records status `"void"` and never pins a
 * regression baseline.
 *
 * @param ledger - Existing improvement ledger
 * @param params - Gate verdict metadata and outcome
 * @returns Updated ledger with the new entry appended
 */
export function recordGateOutcome(
  ledger: EvalGateLedger,
  params: RecordGateOutcomeParams,
): EvalGateLedger {
  const { decision, aggregate } = params.verdict;
  const isVoid = params.activations === 0;
  const pin = !isVoid && decision !== "reject" && aggregate.liftPp > 0;
  const tokenOverheadPct = scoredTokenOverheadPct(aggregate, {
    ...DEFAULT_LIFT_POLICY,
    tokenLeg: params.tokenLeg ?? DEFAULT_LIFT_POLICY.tokenLeg,
  });

  const entry: ImprovementEntry = {
    id: params.id,
    createdAt: params.createdAt,
    weakness: params.weakness,
    ...(params.weaknessRef !== undefined ? { weaknessRef: params.weaknessRef } : {}),
    hypothesis: params.hypothesis,
    baselineVariantId: params.verdict.baselineVariantId,
    candidateVariantId: params.verdict.candidateVariantId,
    decision,
    liftPp: aggregate.liftPp,
    tokenOverheadPct,
    rationale: isVoid
      ? `VOID: the mechanism fired in 0 candidate runs (A/A comparison). Gate said: ${params.verdict.rationale}`
      : params.verdict.rationale,
    ...(pin
      ? {
          regressionBaseline: {
            metric: params.metric,
            baselineVariantId: params.verdict.baselineVariantId,
            candidateVariantId: params.verdict.candidateVariantId,
            liftPp: aggregate.liftPp,
            tokenOverheadPct,
            tiersCovered: aggregate.tiersCovered,
            pinnedAt: params.createdAt,
          },
        }
      : {}),
    status: isVoid ? "void" : statusForDecision(decision),
  };

  return {
    version: ledger.version,
    entries: [...ledger.entries, entry],
  };
}

/**
 * Render an improvement ledger as a concise human-readable table.
 *
 * @param ledger - Improvement ledger to format
 * @returns Multi-line formatted ledger summary
 */
export function formatGateLedger(ledger: EvalGateLedger): string {
  if (ledger.entries.length === 0) return "Improvement ledger: no entries.";
  const header = `Improvement ledger · ${ledger.entries.length} entr${ledger.entries.length === 1 ? "y" : "ies"}`;
  const rows = ledger.entries.map((e) => {
    const lift = `${e.liftPp >= 0 ? "+" : ""}${e.liftPp.toFixed(1)}pp`;
    const pin = e.regressionBaseline !== undefined ? " [baseline pinned]" : "";
    return `  ${e.status.padEnd(8)} ${e.candidateVariantId} vs ${e.baselineVariantId}  ${lift}  — ${e.weakness}${pin}`;
  });
  return [header, ...rows].join("\n");
}

// ─── File Persistence (Effect-TS) ─────────────────────────────────────────────

/**
 * Load an `EvalGateLedger` from disk, falling back to an empty ledger when the
 * file does not yet exist or is unreadable.
 *
 * @param path - Filesystem path to the improvement ledger JSON file
 * @returns Effect producing the loaded or empty ledger
 */
export const loadGateLedger = (path: string): Effect.Effect<EvalGateLedger> =>
  Effect.tryPromise({
    try: async () => {
      const text = await readFile(path, "utf8");
      return JSON.parse(text) as unknown;
    },
    catch: () => emptyGateLedger(),
  }).pipe(
    Effect.flatMap((parsed) =>
      Schema.decodeUnknown(EvalGateLedgerSchema)(parsed).pipe(
        Effect.catchAll(() => Effect.succeed(emptyGateLedger())),
      ),
    ),
    Effect.catchAll(() => Effect.succeed(emptyGateLedger())),
  );

/**
 * Save an `EvalGateLedger` as pretty-printed JSON, creating parent directories as needed.
 *
 * @param path - Destination filesystem path
 * @param ledger - Ledger to write
 * @returns Effect completing on write or failing with `EvalError`
 */
export const saveGateLedger = (
  path: string,
  ledger: EvalGateLedger,
): Effect.Effect<void, EvalError> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(ledger, null, 2), "utf8");
    },
    catch: (cause) =>
      new EvalError({
        message: `Failed to save improvement ledger at ${path}: ${String(cause)}`,
        cause,
      }),
  });
