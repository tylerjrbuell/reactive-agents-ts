import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Effect, Schema } from "effect";
import { EvalError, GateLedgerLoadError } from "../errors/errors.js";
import {
  DEFAULT_LIFT_POLICY,
  GateDecisionSchema,
  LearningEvidenceSchema,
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
  "inconclusive",
);
/**
 * Booked status of a ledger entry. `inconclusive` means the gate could not
 * decide (underpowered): it is never pinned as a regression baseline.
 */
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

/**
 * Audit record of a status correction on an existing gate entry: what the
 * original writer booked and whether the correction removed its pinned baseline.
 */
export const GateEntryCorrectionSchema = Schema.Struct({
  correctedAt: Schema.String,
  reason: Schema.String,
  previousStatus: ImprovementStatusSchema,
  baselineUnpinned: Schema.Boolean,
});
export type GateEntryCorrection = typeof GateEntryCorrectionSchema.Type;

/**
 * Evidence behind a targeted attribution rerun entry (written by the benchmarks
 * package); eval only validates and round-trips it.
 */
export const AttributionEvidenceSchema = Schema.Struct({
  reason: Schema.String,
  before: Schema.Number,
  after: Schema.Number,
  newHarnessReasons: Schema.Array(Schema.String),
  passRateResolvable: Schema.Boolean,
  cells: Schema.Array(Schema.String),
});
export type AttributionEvidence = typeof AttributionEvidenceSchema.Type;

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
  /** `null` on entries whose token overhead was never measured (e.g. inconclusive attribution reruns). */
  tokenOverheadPct: Schema.NullOr(Schema.Number),
  rationale: Schema.String,
  regressionBaseline: Schema.optional(RegressionBaselineSchema),
  /** Present only on attribution entries. */
  attribution: Schema.optional(AttributionEvidenceSchema),
  status: ImprovementStatusSchema,
  /** Present only on a gate entry whose status was re-derived after the fact. */
  correction: Schema.optional(GateEntryCorrectionSchema),
  /** Present only when the gated report carried a learner task partition (`learningSplit`). */
  learningEvidence: Schema.optional(LearningEvidenceSchema),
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
  > &
    Partial<Pick<GateVerdict, "learningEvidence">>;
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
      return "rejected";
    case "underpowered":
      return "inconclusive";
  }
}

/** A verdict pins a regression baseline only when it adopted the candidate with positive lift. */
function pinsBaseline(decision: GateDecision, liftPp: number): boolean {
  return decision !== "reject" && decision !== "underpowered" && liftPp > 0;
}

/**
 * Append a gate verdict to an improvement ledger, returning a new ledger without
 * mutating the input. Zero activations records status `"void"` and never pins a
 * regression baseline. An `underpowered` verdict records status `"inconclusive"`
 * and never pins one either (GH #329: a +1.04pp underpowered result was once
 * booked `rejected` with a pinned baseline).
 *
 * When the verdict carries `learningEvidence` it is copied onto the entry. An
 * incomplete learner read (`complete: false`) never pins a regression baseline and
 * books `"inconclusive"` where the decision would have booked `"adopted"`.
 *
 * @param ledger - Existing improvement ledger
 * @param params - Gate verdict metadata and outcome
 * @returns Updated ledger with the new entry appended
 */
export function recordGateOutcome(
  ledger: EvalGateLedger,
  params: RecordGateOutcomeParams,
): EvalGateLedger {
  const { decision, aggregate, learningEvidence } = params.verdict;
  const isVoid = params.activations === 0;
  const learnerIncomplete = learningEvidence !== undefined && !learningEvidence.complete;
  const pin = !isVoid && !learnerIncomplete && pinsBaseline(decision, aggregate.liftPp);
  const decidedStatus = statusForDecision(decision);
  const status: ImprovementStatus = isVoid
    ? "void"
    : learnerIncomplete && decidedStatus === "adopted"
      ? "inconclusive"
      : decidedStatus;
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
    status,
    ...(learningEvidence !== undefined ? { learningEvidence } : {}),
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

const isEnoent = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT";

/**
 * Load an `EvalGateLedger` from disk. Only a missing file (`ENOENT`) gives an
 * empty ledger. A read error, invalid JSON or a shape the schema rejects fails
 * with `GateLedgerLoadError`; it never degrades to an empty ledger, because a
 * caller that saved that result would erase the recorded history (GH #359).
 *
 * On success the original parsed object is returned (validated, not rebuilt), so
 * key order and keys the schema does not name survive a load then save.
 *
 * @param path - Filesystem path to the improvement ledger JSON file
 * @returns Effect producing the loaded ledger, or failing with `GateLedgerLoadError`
 */
export const loadGateLedger = (
  path: string,
): Effect.Effect<EvalGateLedger, GateLedgerLoadError> => {
  const fail = (reason: string, cause: unknown) =>
    new GateLedgerLoadError({
      message: `Failed to load improvement ledger at ${path}: ${reason}`,
      path,
      cause,
    });

  return Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: (cause) => cause,
  }).pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        isEnoent(cause)
          ? Effect.succeed(emptyGateLedger())
          : Effect.fail(fail(`read error: ${String(cause)}`, cause)),
      onSuccess: (text) =>
        Effect.try({
          try: () => JSON.parse(text) as unknown,
          catch: (cause) => fail(`invalid JSON: ${String(cause)}`, cause),
        }).pipe(
          Effect.flatMap((parsed) =>
            Schema.decodeUnknown(EvalGateLedgerSchema)(parsed).pipe(
              Effect.mapError((cause) => fail(`schema decode error: ${cause.message}`, cause)),
              // Return the original parsed value: decode rebuilds objects and reorders keys.
              Effect.flatMap(() =>
                Schema.is(EvalGateLedgerSchema)(parsed)
                  ? Effect.succeed(parsed)
                  : Effect.fail(fail("schema guard rejected a value decode accepted", parsed)),
              ),
            ),
          ),
        ),
    }),
  );
};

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
