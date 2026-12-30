/**
 * Plan 8 K1 / Step 2 S3 reader: the kernel's reconciled `TerminalOutcome` rides
 * the strategy result as `metadata.extensions.terminalOutcome` (an opaque
 * `unknown` slot). This is the single validated read of that slot, shared by
 * the success derivation (veto), run finalization (authority fold + bus publish),
 * `run()`, `runStream()`, and trust receipt assembly so every surface reads one
 * reconciled record instead of rebuilding from `reasoningSteps` or recompiling
 * the run contract.
 */
import type { AgentEvent, DeliverableReceipt, InterventionReceipt, TerminatedBy, ToolCallFailureKind } from "@reactive-agents/core";
import { regradeOutputDeliverables, type OutputDeliverableCheck } from "@reactive-agents/reasoning";

export type ReconciledOutcome = NonNullable<
  Extract<AgentEvent, { _tag: "AgentCompleted" }>["outcome"]
>;

type ReconciledToolCall = NonNullable<ReconciledOutcome["toolCalls"]>[number];

const STATUSES: readonly string[] = ["completed", "partial", "abstained", "failed"];
const PROVENANCES: readonly string[] = ["model-final", "synthesized", "tool-artifact", "sentinel", "none"];
const INTERVENTION_AUTHORITIES: readonly string[] = ["deterministic", "model-grade", "lexical"];
const FAILURE_KINDS: readonly ToolCallFailureKind[] = ["not-executed", "refused", "failed", "timed-out"];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isStringArray = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

function readDeliverables(v: unknown): readonly DeliverableReceipt[] | null | undefined {
  if (v === null) return null;
  if (!Array.isArray(v)) return undefined;
  const out: DeliverableReceipt[] = [];
  for (const item of v) {
    if (!isRecord(item) || typeof item.spec !== "string" || typeof item.produced !== "boolean") {
      return undefined;
    }
    out.push({ spec: item.spec, produced: item.produced });
  }
  return out;
}

function readToolCalls(v: unknown): readonly ReconciledToolCall[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: ReconciledToolCall[] = [];
  for (const item of v) {
    if (
      !isRecord(item) ||
      typeof item.name !== "string" ||
      typeof item.ok !== "boolean" ||
      (item.target !== undefined && typeof item.target !== "string")
    ) {
      return undefined;
    }
    const failureKind =
      typeof item.failureKind === "string" && (FAILURE_KINDS as readonly string[]).includes(item.failureKind)
        ? (item.failureKind as ToolCallFailureKind)
        : undefined;
    out.push({
      name: item.name,
      ok: item.ok,
      ...(item.target !== undefined ? { target: item.target } : {}),
      ...(item.empty === true ? { empty: true as const } : {}),
      ...(failureKind !== undefined ? { failureKind } : {}),
    });
  }
  return out;
}

function readInterventions(v: unknown): readonly InterventionReceipt[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: InterventionReceipt[] = [];
  for (const item of v) {
    if (
      !isRecord(item) ||
      typeof item.actor !== "string" ||
      typeof item.authorityClass !== "string" ||
      !INTERVENTION_AUTHORITIES.includes(item.authorityClass) ||
      typeof item.evidence !== "string" ||
      typeof item.whatChanged !== "string" ||
      typeof item.iter !== "number" ||
      !Number.isFinite(item.iter)
    ) {
      return undefined;
    }
    out.push({
      actor: item.actor,
      authorityClass: item.authorityClass as InterventionReceipt["authorityClass"],
      evidence: item.evidence,
      whatChanged: item.whatChanged,
      iter: item.iter,
    });
  }
  return out;
}

/**
 * Validated read of the additive optional outcome fields (deliverable decision,
 * verifier verdict, outstanding ids, errorClass, finalStatus, and S3 receipt
 * facts: deliverables, toolCalls, interventions). A malformed field is DROPPED
 * (never throws, never fabricates) without voiding the outcome.
 */
function readOptionalOutcomeFields(raw: Record<string, unknown>): Partial<ReconciledOutcome> {
  const out: { -readonly [K in keyof ReconciledOutcome]?: ReconciledOutcome[K] } = {};
  const d = raw.deliverable;
  if (d === null) out.deliverable = null;
  else if (
    isRecord(d) && (d.outcome === "pass" || d.outcome === "block") &&
    typeof d.reason === "string" && typeof d.accepted === "boolean"
  ) {
    out.deliverable = { outcome: d.outcome, reason: d.reason, accepted: d.accepted };
  }
  const vv = raw.verifierVerdict;
  if (vv === null) out.verifierVerdict = null;
  else if (isRecord(vv) && typeof vv.verified === "boolean" && isStringArray(vv.failedChecks)) {
    out.verifierVerdict = { verified: vv.verified, failedChecks: vv.failedChecks };
  }
  if (isStringArray(raw.outstanding)) out.outstanding = raw.outstanding;
  if (typeof raw.errorClass === "string") out.errorClass = raw.errorClass;
  if (typeof raw.finalStatus === "string") out.finalStatus = raw.finalStatus;
  const deliverables = readDeliverables(raw.deliverables);
  if (deliverables !== undefined) out.deliverables = deliverables;
  const toolCalls = readToolCalls(raw.toolCalls);
  if (toolCalls !== undefined) out.toolCalls = toolCalls;
  const interventions = readInterventions(raw.interventions);
  if (interventions !== undefined) out.interventions = interventions;
  if (raw.reportsToolGap === true) out.reportsToolGap = true;
  return out;
}

/**
 * Read + validate `metadata.extensions.terminalOutcome`. Returns `undefined`
 * when absent or malformed (never throws) — a malformed slot must not
 * fabricate a verdict.
 */
export function readTerminalOutcome(
  metadata: { readonly extensions?: Readonly<Record<string, unknown>> } | undefined,
): ReconciledOutcome | undefined {
  const raw = metadata?.extensions?.["terminalOutcome"];
  if (!isRecord(raw)) return undefined;
  const { status, terminatedBy, provenance, verdict, answerSatisfied, success } = raw;
  if (typeof status !== "string" || !STATUSES.includes(status)) return undefined;
  if (typeof provenance !== "string" || !PROVENANCES.includes(provenance)) return undefined;
  if (typeof success !== "boolean") return undefined;
  if (terminatedBy !== null && typeof terminatedBy !== "string") return undefined;
  if (answerSatisfied !== null && typeof answerSatisfied !== "boolean") return undefined;
  let v: ReconciledOutcome["verdict"] = null;
  if (verdict !== null) {
    if (!isRecord(verdict) || typeof verdict.accepted !== "boolean" || typeof verdict.summary !== "string") {
      return undefined;
    }
    v = { accepted: verdict.accepted, summary: verdict.summary };
  }
  return {
    ...readOptionalOutcomeFields(raw),
    ...(typeof raw.authority === "string" ? { authority: raw.authority } : {}),
    status: status as ReconciledOutcome["status"],
    terminatedBy,
    provenance: provenance as ReconciledOutcome["provenance"],
    verdict: v,
    answerSatisfied,
    success,
  };
}

/**
 * Validated read of `metadata.extensions.terminalOutcome.outputDeliverableChecks`
 * — the kernel's index/pattern pointers for `OutputContains` deliverables, used
 * only when a post-kernel runtime stage changed `result.output`.
 */
export function readOutputDeliverableChecks(
  metadata: { readonly extensions?: Readonly<Record<string, unknown>> } | undefined,
): readonly OutputDeliverableCheck[] | undefined {
  const raw = metadata?.extensions?.["terminalOutcome"];
  if (!isRecord(raw) || !Array.isArray(raw.outputDeliverableChecks)) return undefined;
  const out: OutputDeliverableCheck[] = [];
  for (const item of raw.outputDeliverableChecks) {
    if (
      !isRecord(item) ||
      typeof item.index !== "number" ||
      !Number.isInteger(item.index) ||
      item.index < 0 ||
      typeof item.pattern !== "string"
    ) {
      return undefined;
    }
    out.push({ index: item.index, pattern: item.pattern });
  }
  return out;
}

/**
 * Reconcile answer-section (`OutputContains`) deliverables against the shipped
 * output when a post-kernel runtime stage changed the text (e.g. verification
 * `onReject: "block"` withholding output to `""`, or `sanitizeOutput` stripping
 * tags). File deliverables stay untouched; unchanged output is a zero-cost
 * identity return. Never recompiles the run contract or scans steps.
 */
export function reconcileDeliverablesForOutput(
  outcome: ReconciledOutcome,
  metadata: { readonly extensions?: Readonly<Record<string, unknown>> } | undefined,
  kernelOutput: string,
  shippedOutput: string,
): ReconciledOutcome {
  if (
    shippedOutput === kernelOutput ||
    !outcome.deliverables ||
    outcome.deliverables.length === 0
  ) {
    return outcome;
  }
  const checks = readOutputDeliverableChecks(metadata);
  if (!checks || checks.length === 0) return outcome;
  const regraded = regradeOutputDeliverables(outcome.deliverables, checks, shippedOutput);
  return regraded === outcome.deliverables ? outcome : { ...outcome, deliverables: regraded };
}

/**
 * Runtime-attached folded outcome per `TaskResult` (internal weak table: no
 * enumerable keys added to `TaskResult`, GC'd with the result).
 */
const attachedReconciledOutcomes = new WeakMap<object, ReconciledOutcome>();

/** Attach the runtime-folded `ReconciledOutcome` to a finalized `TaskResult`. */
export function attachReconciledOutcome(result: object, outcome: ReconciledOutcome): void {
  attachedReconciledOutcomes.set(result, outcome);
}

/**
 * Read the single folded `ReconciledOutcome` for a `TaskResult`: prefers the
 * runtime-folded attachment from `finalizeRun`, falling back to a direct read
 * of `result.metadata.extensions.terminalOutcome` for callers/tests that pass a
 * strategy-minted `TaskResult` without running `finalizeRun`.
 */
export function readReconciledOutcome(
  result: { readonly metadata?: { readonly extensions?: Readonly<Record<string, unknown>> } } | undefined,
): ReconciledOutcome | undefined {
  if (result === undefined) return undefined;
  return attachedReconciledOutcomes.get(result) ?? readTerminalOutcome(result.metadata);
}

/**
 * Derive the `goalAchieved` signal from the kernel's `terminatedBy` value.
 *
 * See {@link AgentResult.goalAchieved} for semantics.
 */
export function deriveGoalAchieved(terminatedBy: TerminatedBy | undefined): boolean | null {
  switch (terminatedBy) {
    case "final_answer_tool":
    case "final_answer":
      return true;
    case "max_iterations":
    case "guard_stop":
    case "budget_exceeded":
    case "llm_error":
    case "abstained":
      return false;
    case "end_turn":
    case undefined:
      return null;
  }
}

/**
 * Pure `goalAchieved` rule over `terminatedBy` and the reconciled outcome's
 * `deliverables`:
 *   1. Any declared deliverable missing → `false`.
 *   2. All declared deliverables produced → upgrade `null` → `true` (explicit
 *      `false` stays `false`).
 *   3. No declared deliverables (`undefined`, `null`, or `[]`) → the
 *      `terminatedBy` heuristic verbatim.
 */
export function goalAchievedFromOutcome(
  terminatedBy: TerminatedBy | undefined,
  deliverables: readonly DeliverableReceipt[] | null | undefined,
): boolean | null {
  const base = deriveGoalAchieved(terminatedBy);
  if (!deliverables || deliverables.length === 0) return base;
  if (deliverables.some((d) => !d.produced)) return false;
  return base === false ? false : true;
}

/**
 * Carry prior-pass receipt facts (`toolCalls`, `interventions`, and landed
 * non-output deliverables) across a runtime-driven continuation or verification
 * retry pass that overwrites `ctx.metadata.reasoningResult`. Reads only the
 * minted `TerminalOutcome` slots — never recompiles a contract or scans steps.
 */
export function mergePriorPassOutcome<
  T extends { readonly metadata: { readonly extensions?: Readonly<Record<string, unknown>> } },
>(
  prevResult: { readonly metadata?: { readonly extensions?: Readonly<Record<string, unknown>> } } | undefined,
  nextResult: T,
): T {
  const prev = readTerminalOutcome(prevResult?.metadata);
  const nextRaw = nextResult.metadata.extensions?.["terminalOutcome"];
  if (prev === undefined || !isRecord(nextRaw)) return nextResult;
  const next = readTerminalOutcome(nextResult.metadata);
  if (next === undefined) return nextResult;

  const prevTools = prev.toolCalls ?? [];
  const nextTools = next.toolCalls ?? [];
  const mergedTools = prevTools.length > 0 ? [...prevTools, ...nextTools] : next.toolCalls;

  const prevIv = prev.interventions ?? [];
  const nextIv = next.interventions ?? [];
  const mergedIv = prevIv.length > 0 ? [...prevIv, ...nextIv] : next.interventions;

  let mergedDeliverables = next.deliverables;
  if (mergedDeliverables === undefined && prev.deliverables !== undefined) {
    mergedDeliverables = prev.deliverables;
  } else if (prev.deliverables && prev.deliverables.length > 0 && mergedDeliverables && mergedDeliverables.length > 0) {
    const outputIndices = new Set((readOutputDeliverableChecks(nextResult.metadata) ?? []).map((c) => c.index));
    const prevProduced = new Set(prev.deliverables.filter((d) => d.produced).map((d) => d.spec));
    mergedDeliverables = mergedDeliverables.map((d, idx) =>
      !d.produced && !outputIndices.has(idx) && prevProduced.has(d.spec) ? { spec: d.spec, produced: true } : d,
    );
  }

  return {
    ...nextResult,
    metadata: {
      ...nextResult.metadata,
      extensions: {
        ...nextResult.metadata.extensions,
        terminalOutcome: {
          ...nextRaw,
          ...(mergedTools !== undefined ? { toolCalls: mergedTools } : {}),
          ...(mergedIv !== undefined ? { interventions: mergedIv } : {}),
          ...(mergedDeliverables !== undefined ? { deliverables: mergedDeliverables } : {}),
        },
      },
    },
  };
}
