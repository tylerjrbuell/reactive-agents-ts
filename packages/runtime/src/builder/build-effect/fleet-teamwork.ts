/**
 * Governed Orchestrator Fleet Teamwork contracts and plan runner (Track B, Slice B-1, #470).
 *
 * Pure `Effect.Schema` definitions and an Effect-typed orchestration helper
 * built directly on top of {@link carveChildBudget}, {@link narrowDelegationPolicy},
 * {@link DelegationBriefSchema}, {@link DelegationReportSchema}, and
 * {@link verifyChildDelegationReceipt} from `./governed-delegation.js`.
 *
 * Guarantees (fail-closed):
 * 1. **Budget exhaustion denial** via sequential `carveChildBudget` carving
 *    (prevents parallel double-spend across fan-out legs).
 * 2. **Privilege escalation denial** (`child ⊄ parent`) verified against
 *    `narrowDelegationPolicy` for tool allow/deny lists, access level, and egress flags.
 * 3. **Receipt verification denial** via `verifyChildDelegationReceipt` on every
 *    child report before returning results or synthesizing fan-out output.
 * 4. **Rolled-up parent + Σ(children) accounting** computed from verified
 *    `RunAssessmentContract` efficiency facts rather than self-reported claims.
 */
import { Data, Effect, Schema } from "effect";
import type { RunAssessmentContract } from "@reactive-agents/core";
import {
  DelegationBriefSchema,
  DelegationEgressPolicySchema,
  DelegationReportSchema,
  DelegationToolPolicySchema,
  carveChildBudget,
  narrowDelegationPolicy,
  verifyChildDelegationReceipt,
  type BudgetDenialDimension,
  type DelegationBrief,
  type DelegationBudget,
  type DelegationEgressPolicy,
  type DelegationReceiptVerification,
  type DelegationReport,
  type DelegationToolPolicy,
} from "./governed-delegation.js";

/** Default maximum concurrency for `fanout-synthesis` delegation legs. */
export const DEFAULT_MAX_PARALLEL_LEGS = 4;

/** Role of a Bot within a fleet workspace. */
export const BotRoleSchema = Schema.Literal("specialist", "orchestrator");
/** Role of a Bot within a fleet workspace. */
export type BotRole = typeof BotRoleSchema.Type;

/** Supported governed multi-agent teamwork patterns. */
export const FleetTeamPatternSchema = Schema.Literal(
  "router",
  "fanout-synthesis",
  "maker-checker",
);
/** Supported governed multi-agent teamwork patterns. */
export type FleetTeamPattern = typeof FleetTeamPatternSchema.Type;

/** Verbs an Orchestrator may be permitted to invoke against a peer Bot. */
export const FleetDelegationVerbSchema = Schema.Literal(
  "ask_bot",
  "delegate_to_bot",
  "run_team_fanout",
);
/** Verbs an Orchestrator may be permitted to invoke against a peer Bot. */
export type FleetDelegationVerb = typeof FleetDelegationVerbSchema.Type;

const NonNegativeFiniteNumber = Schema.Number.pipe(Schema.finite(), Schema.nonNegative());
const PositiveInt = Schema.Int.pipe(Schema.positive());

/** Per-peer delegation contract constraining an Orchestrator → Peer Bot link. */
export const FleetPeerContractSchema = Schema.Struct({
  /** Target peer Bot identifier (non-empty). */
  peerBotId: Schema.NonEmptyString,
  /** Verbs allowed when calling this peer Bot (empty list denies all calls). */
  allowedVerbs: Schema.Array(FleetDelegationVerbSchema),
  /** Optional USD cost ceiling for a single delegation to this peer. */
  maxCostUsd: Schema.optional(NonNegativeFiniteNumber),
  /** Optional billed-token ceiling for a single delegation to this peer. */
  maxTokens: Schema.optional(NonNegativeFiniteNumber),
  /** Optional kernel-iteration ceiling for a single delegation to this peer. */
  maxIterations: Schema.optional(NonNegativeFiniteNumber),
  /** Optional tool policy ceiling for this peer (never widens parent policy). */
  toolPolicy: Schema.optional(DelegationToolPolicySchema),
  /** Optional egress policy ceiling for this peer (never widens parent policy). */
  egressPolicy: Schema.optional(DelegationEgressPolicySchema),
  /** Whether a DecisionGate approval is required before delegating to this peer. */
  requireApproval: Schema.optional(Schema.Boolean),
});
/** Per-peer delegation contract type. */
export type FleetPeerContract = typeof FleetPeerContractSchema.Type;

/** Orchestrator fleet teamwork configuration. */
export const FleetTeamConfigSchema = Schema.Struct({
  /** Governed teamwork preset used by this Orchestrator. */
  pattern: FleetTeamPatternSchema,
  /** Peer Bot contracts authorizing delegation targets and bounds. */
  peers: Schema.Array(FleetPeerContractSchema),
  /** Optional maximum parallel legs for `fanout-synthesis` (defaults to {@link DEFAULT_MAX_PARALLEL_LEGS}). */
  maxParallelLegs: Schema.optional(PositiveInt),
});
/** Orchestrator fleet teamwork configuration type. */
export type FleetTeamConfig = typeof FleetTeamConfigSchema.Type;

/** Machine-readable failure codes emitted by {@link FleetDelegationError}. */
export type FleetDelegationErrorCode =
  | "invalid-plan"
  | "budget-denied"
  | "privilege-escalation"
  | "receipt-verification-failed"
  | "checker-rejected"
  | "execution-failed";

/** Typed Effect error for governed fleet delegation failures. */
export class FleetDelegationError extends Data.TaggedError("FleetDelegationError")<{
  readonly code: FleetDelegationErrorCode;
  readonly message: string;
  readonly delegationId?: string;
  readonly peerBotId?: string;
  readonly dimension?: BudgetDenialDimension;
  readonly verification?: DelegationReceiptVerification;
}> {}

/** Outcome of checking whether a child policy attempts to widen a parent policy. */
export type PolicyEscalationCheckResult =
  | { readonly ok: true; readonly narrowed: DelegationToolPolicy }
  | { readonly ok: false; readonly reasons: readonly string[]; readonly narrowed: DelegationToolPolicy };

/**
 * Pure monotonic containment check verifying `requested ⊆ parent`.
 *
 * Uses {@link narrowDelegationPolicy} as the single source of truth for
 * narrowing semantics and reports every dimension where `requested` attempts
 * to exceed `parent` (tool allowlist, denied tool, access level, or egress flags).
 */
export const checkPolicyEscalation = (
  parent: DelegationToolPolicy,
  requested: DelegationToolPolicy,
): PolicyEscalationCheckResult => {
  const narrowed = narrowDelegationPolicy(parent, requested);
  const reasons: string[] = [];

  if (requested.allow !== undefined) {
    const parentDenySet = new Set(parent.deny ?? []);
    const narrowedAllowSet = new Set(narrowed.allow ?? []);
    for (const tool of requested.allow) {
      if (parentDenySet.has(tool)) {
        reasons.push(`Tool "${tool}" is denied by parent policy.`);
      } else if (parent.allow !== undefined && !narrowedAllowSet.has(tool)) {
        reasons.push(`Tool "${tool}" is not allowed by parent policy.`);
      }
    }
  }

  if (parent.access === "read-only" && requested.access === "inherit") {
    reasons.push(`Access level "inherit" cannot widen parent "read-only" policy.`);
  }

  if (parent.egress !== undefined && requested.egress !== undefined) {
    const flags: readonly (keyof DelegationEgressPolicy)[] = [
      "allowNetwork",
      "allowFileWrite",
      "allowShell",
    ];
    for (const flag of flags) {
      if (!parent.egress[flag] && requested.egress[flag]) {
        reasons.push(`Egress flag "${flag}" cannot be enabled under stricter parent policy.`);
      }
    }
  }

  return reasons.length === 0 ? { ok: true, narrowed } : { ok: false, reasons, narrowed };
};

/** Input describing a single planned delegation leg to a peer Bot. */
export interface FleetDelegationLegInput {
  /** Unique identifier linking the issued brief and returned report. */
  readonly delegationId: string;
  /** Target peer Bot ID (must match a contract in `teamConfig.peers`). */
  readonly peerBotId: string;
  /** Delegation verb invoked for this leg. */
  readonly verb: FleetDelegationVerb;
  /** Concrete objective passed to the peer Bot. */
  readonly objective: string;
  /** Optional explicit budget request (defaults to contract caps when omitted). */
  readonly requestedBudget?: DelegationBudget;
  /** Optional explicit tool/access/egress request (checked for `child ⊆ parent`). */
  readonly requestedPolicy?: DelegationToolPolicy;
  /** Delegation depth (defaults to `1`). */
  readonly depth?: number;
  /** Maximum permitted delegation depth (defaults to `2`). */
  readonly maxDepth?: number;
  /** Optional ISO-8601 issue timestamp forwarded onto the brief. */
  readonly issuedAt?: string | null;
}

/** Raw outcome returned by a caller-supplied leg executor before verification. */
export interface FleetLegExecutionOutcome {
  /** Child's self-reported delegation report (validated with {@link DelegationReportSchema}). */
  readonly report: DelegationReport;
  /** C5 RunAssessment evidence used by {@link verifyChildDelegationReceipt}. */
  readonly assessment: RunAssessmentContract | null | undefined;
}

/** Effect-typed executor callback invoked for each governed delegation leg. */
export type FleetLegExecutor = (
  brief: DelegationBrief,
  leg: FleetDelegationLegInput,
  contract: FleetPeerContract,
) => Effect.Effect<FleetLegExecutionOutcome, FleetDelegationError>;

/** Result recorded for a single executed delegation leg. */
export interface FleetLegResult {
  readonly delegationId: string;
  readonly peerBotId: string;
  readonly verb: FleetDelegationVerb;
  readonly status: "completed" | "partial" | "failed" | "aborted" | "unknown";
  readonly brief: DelegationBrief;
  readonly report?: DelegationReport;
  readonly verification?: DelegationReceiptVerification;
  readonly tokensUsed: number;
  readonly costUsd: number;
  readonly error?: string;
}

/** Rolled-up parent + Σ(children) token and cost summary. */
export interface FleetDelegationTotals {
  readonly parentTokensUsed: number;
  readonly childrenTokensUsed: number;
  readonly totalTokensUsed: number;
  readonly parentCostUsd: number;
  readonly childrenCostUsd: number;
  readonly totalCostUsd: number;
}

/** Result returned by {@link executeGovernedDelegationPlan}. */
export interface FleetDelegationPlanResult {
  readonly pattern: FleetTeamPattern;
  readonly status: "completed" | "partial" | "failed";
  readonly legs: readonly FleetLegResult[];
  readonly synthesizedSummary: string;
  readonly totals: FleetDelegationTotals;
  readonly remainingParentBudget: DelegationBudget;
}

/** Inputs for {@link executeGovernedDelegationPlan}. */
export interface FleetDelegationPlanInput {
  /** Task identifier of the delegating parent run. */
  readonly parentTaskId: string;
  /** Remaining parent budget available to carve across child legs. */
  readonly parentBudget: DelegationBudget;
  /** Parent tool/access/egress policy envelope (monotonic upper bound). */
  readonly parentPolicy: DelegationToolPolicy;
  /** Fleet teamwork configuration authorizing peers and pattern. */
  readonly teamConfig: FleetTeamConfig;
  /** Planned delegation legs (for `maker-checker`, first leg is the maker). */
  readonly legs: readonly FleetDelegationLegInput[];
  /** Optional explicit checker leg for `maker-checker` (falls back to `legs[1]`). */
  readonly checkerLeg?: FleetDelegationLegInput;
  /** Parent's own billed token usage included in rolled-up totals (defaults to `0`). */
  readonly parentTokensUsed?: number;
  /** Parent's own estimated USD cost included in rolled-up totals (defaults to `0`). */
  readonly parentCostUsd?: number;
  /** Optional custom synthesizer for `fanout-synthesis` (receives verified legs). */
  readonly synthesize?: (verifiedLegs: readonly FleetLegResult[]) => string;
  /** Effect-typed executor callback running one validated brief. */
  readonly executeLeg: FleetLegExecutor;
}

interface PreparedLeg {
  readonly leg: FleetDelegationLegInput;
  readonly contract: FleetPeerContract;
  readonly brief: DelegationBrief;
}

const roundMicro = (value: number): number => Math.round(value * 1e6) / 1e6;

const mergePolicyRequests = (
  contract: FleetPeerContract,
  requested: DelegationToolPolicy | undefined,
): { readonly contractPolicy: DelegationToolPolicy; readonly effectiveRequest: DelegationToolPolicy } => {
  const contractPolicy: DelegationToolPolicy = {
    ...(contract.toolPolicy ?? {}),
    ...(contract.egressPolicy !== undefined ? { egress: contract.egressPolicy } : {}),
  };
  const effectiveRequest: DelegationToolPolicy = {
    ...(contractPolicy.allow !== undefined ? { allow: contractPolicy.allow } : {}),
    ...(contractPolicy.deny !== undefined ? { deny: contractPolicy.deny } : {}),
    ...(contractPolicy.access !== undefined ? { access: contractPolicy.access } : {}),
    ...(contractPolicy.egress !== undefined ? { egress: contractPolicy.egress } : {}),
    ...(requested?.allow !== undefined ? { allow: requested.allow } : {}),
    ...(requested?.deny !== undefined ? { deny: [...(contractPolicy.deny ?? []), ...requested.deny] } : {}),
    ...(requested?.access !== undefined ? { access: requested.access } : {}),
    ...(requested?.egress !== undefined ? { egress: requested.egress } : {}),
  };
  return { contractPolicy, effectiveRequest };
};

const resolveRequestedBudget = (
  contract: FleetPeerContract,
  requested: DelegationBudget | undefined,
): DelegationBudget => ({
  ...(requested?.maxTokens !== undefined
    ? { maxTokens: requested.maxTokens }
    : contract.maxTokens !== undefined
      ? { maxTokens: contract.maxTokens }
      : {}),
  ...(requested?.maxCostUsd !== undefined
    ? { maxCostUsd: requested.maxCostUsd }
    : contract.maxCostUsd !== undefined
      ? { maxCostUsd: contract.maxCostUsd }
      : {}),
  ...(requested?.maxIterations !== undefined
    ? { maxIterations: requested.maxIterations }
    : contract.maxIterations !== undefined
      ? { maxIterations: contract.maxIterations }
      : {}),
});

const prepareLeg = (
  parentTaskId: string,
  remainingBudget: DelegationBudget,
  parentPolicy: DelegationToolPolicy,
  peersById: ReadonlyMap<string, FleetPeerContract>,
  leg: FleetDelegationLegInput,
): Effect.Effect<{ readonly prepared: PreparedLeg; readonly remainingAfter: DelegationBudget }, FleetDelegationError> =>
  Effect.gen(function* () {
    const contract = peersById.get(leg.peerBotId);
    if (contract === undefined) {
      return yield* Effect.fail(
        new FleetDelegationError({
          code: "invalid-plan",
          message: `Peer bot "${leg.peerBotId}" is not authorized in teamConfig.peers.`,
          delegationId: leg.delegationId,
          peerBotId: leg.peerBotId,
        }),
      );
    }

    if (!contract.allowedVerbs.includes(leg.verb)) {
      return yield* Effect.fail(
        new FleetDelegationError({
          code: "invalid-plan",
          message: `Verb "${leg.verb}" is not permitted for peer bot "${leg.peerBotId}".`,
          delegationId: leg.delegationId,
          peerBotId: leg.peerBotId,
        }),
      );
    }

    const depth = leg.depth ?? 1;
    const maxDepth = leg.maxDepth ?? 2;
    if (depth > maxDepth || depth < 1) {
      return yield* Effect.fail(
        new FleetDelegationError({
          code: "invalid-plan",
          message: `Delegation depth (${depth}) exceeds allowed maxDepth (${maxDepth}) for "${leg.delegationId}".`,
          delegationId: leg.delegationId,
          peerBotId: leg.peerBotId,
        }),
      );
    }

    const { contractPolicy, effectiveRequest } = mergePolicyRequests(contract, leg.requestedPolicy);

    const contractEscalation = checkPolicyEscalation(parentPolicy, contractPolicy);
    if (!contractEscalation.ok) {
      return yield* Effect.fail(
        new FleetDelegationError({
          code: "privilege-escalation",
          message: `Peer contract for "${leg.peerBotId}" widens parent policy: ${contractEscalation.reasons.join(" ")}`,
          delegationId: leg.delegationId,
          peerBotId: leg.peerBotId,
        }),
      );
    }

    const requestEscalation = checkPolicyEscalation(parentPolicy, effectiveRequest);
    if (!requestEscalation.ok) {
      return yield* Effect.fail(
        new FleetDelegationError({
          code: "privilege-escalation",
          message: `Delegation "${leg.delegationId}" widens parent policy: ${requestEscalation.reasons.join(" ")}`,
          delegationId: leg.delegationId,
          peerBotId: leg.peerBotId,
        }),
      );
    }

    const narrowedPolicy = narrowDelegationPolicy(parentPolicy, effectiveRequest);
    const requestedBudget = resolveRequestedBudget(contract, leg.requestedBudget);

    const contractCap: DelegationBudget = {
      ...(contract.maxTokens !== undefined ? { maxTokens: contract.maxTokens } : {}),
      ...(contract.maxCostUsd !== undefined ? { maxCostUsd: contract.maxCostUsd } : {}),
      ...(contract.maxIterations !== undefined ? { maxIterations: contract.maxIterations } : {}),
    };
    const withinContract = carveChildBudget(contractCap, requestedBudget);
    if (!withinContract.ok) {
      return yield* Effect.fail(
        new FleetDelegationError({
          code: "budget-denied",
          message: `Peer contract cap denied for "${leg.peerBotId}": ${withinContract.reason}`,
          delegationId: leg.delegationId,
          peerBotId: leg.peerBotId,
          dimension: withinContract.deniedDimension,
        }),
      );
    }

    const carved = carveChildBudget(remainingBudget, requestedBudget);
    if (!carved.ok) {
      return yield* Effect.fail(
        new FleetDelegationError({
          code: "budget-denied",
          message: carved.reason,
          delegationId: leg.delegationId,
          peerBotId: leg.peerBotId,
          dimension: carved.deniedDimension,
        }),
      );
    }

    const rawBrief = {
      schemaVersion: "c5-delegation-brief.v1" as const,
      delegationId: leg.delegationId,
      parentTaskId,
      childName: leg.peerBotId,
      objective: leg.objective,
      budget: carved.allocated,
      policy: narrowedPolicy,
      depth,
      maxDepth,
      ...(leg.issuedAt !== undefined ? { issuedAt: leg.issuedAt } : {}),
    };

    const brief = yield* Schema.decodeUnknown(DelegationBriefSchema)(rawBrief).pipe(
      Effect.mapError(
        (cause) =>
          new FleetDelegationError({
            code: "invalid-plan",
            message: `Invalid DelegationBrief for "${leg.delegationId}": ${String(cause)}`,
            delegationId: leg.delegationId,
            peerBotId: leg.peerBotId,
          }),
      ),
    );

    return {
      prepared: { leg, contract, brief },
      remainingAfter: carved.parentRemainingAfter,
    };
  });

const verifyOutcome = (
  prepared: PreparedLeg,
  outcome: FleetLegExecutionOutcome,
): Effect.Effect<FleetLegResult, FleetDelegationError> =>
  Effect.gen(function* () {
    const report = yield* Schema.decodeUnknown(DelegationReportSchema)(outcome.report).pipe(
      Effect.mapError(
        (cause) =>
          new FleetDelegationError({
            code: "invalid-plan",
            message: `Invalid DelegationReport for "${prepared.leg.delegationId}": ${String(cause)}`,
            delegationId: prepared.leg.delegationId,
            peerBotId: prepared.leg.peerBotId,
          }),
      ),
    );

    const verification = verifyChildDelegationReceipt(
      report,
      outcome.assessment,
      prepared.brief.budget,
    );
    if (!verification.verified) {
      const details = verification.mismatches.map((m) => `${m.code}: ${m.detail}`).join("; ");
      return yield* Effect.fail(
        new FleetDelegationError({
          code: "receipt-verification-failed",
          message: `Child receipt verification failed for "${prepared.leg.delegationId}": ${details}`,
          delegationId: prepared.leg.delegationId,
          peerBotId: prepared.leg.peerBotId,
          verification,
        }),
      );
    }

    const tokensUsed = verification.assessment?.efficiency.totalBilledTokens ?? 0;
    const costUsd = roundMicro(verification.assessment?.efficiency.estimatedCostUsd ?? 0);

    return {
      delegationId: prepared.leg.delegationId,
      peerBotId: prepared.leg.peerBotId,
      verb: prepared.leg.verb,
      status: verification.effectiveStatus,
      brief: prepared.brief,
      report,
      verification,
      tokensUsed,
      costUsd,
    };
  });

const computeTotals = (
  parentTokensUsed: number,
  parentCostUsd: number,
  legs: readonly FleetLegResult[],
): FleetDelegationTotals => {
  const childrenTokensUsed = legs.reduce((sum, leg) => sum + leg.tokensUsed, 0);
  const childrenCostUsd = roundMicro(legs.reduce((sum, leg) => sum + leg.costUsd, 0));
  return {
    parentTokensUsed,
    childrenTokensUsed,
    totalTokensUsed: parentTokensUsed + childrenTokensUsed,
    parentCostUsd: roundMicro(parentCostUsd),
    childrenCostUsd,
    totalCostUsd: roundMicro(parentCostUsd + childrenCostUsd),
  };
};

const defaultSynthesize = (legs: readonly FleetLegResult[]): string =>
  legs
    .filter((leg) => leg.status === "completed" && leg.report !== undefined)
    .map((leg) => `[${leg.peerBotId}] ${leg.report!.summary}`)
    .join("\n");

/**
 * Pure Effect orchestration helper executing governed fleet delegation plans.
 *
 * Supports:
 * - `"router"`: single-leg (or sequential) governed delegation.
 * - `"fanout-synthesis"`: sequential budget carving + parallel execution up to
 *   `maxParallelLegs` + partial executor-failure rollup + receipt-verified synthesis.
 * - `"maker-checker"`: maker executes and verifies first, then checker audits
 *   against its own carved budget and receipt; fails closed with `"checker-rejected"`
 *   when the checker does not approve the output.
 */
export const executeGovernedDelegationPlan = (
  input: FleetDelegationPlanInput,
): Effect.Effect<FleetDelegationPlanResult, FleetDelegationError> =>
  Effect.gen(function* () {
    const teamConfig = yield* Schema.decodeUnknown(FleetTeamConfigSchema)(input.teamConfig).pipe(
      Effect.mapError(
        (cause) =>
          new FleetDelegationError({
            code: "invalid-plan",
            message: `Invalid FleetTeamConfig: ${String(cause)}`,
          }),
      ),
    );

    if (input.legs.length === 0) {
      return yield* Effect.fail(
        new FleetDelegationError({
          code: "invalid-plan",
          message: "Delegation plan must contain at least one leg.",
        }),
      );
    }

    const peersById = new Map<string, FleetPeerContract>(
      teamConfig.peers.map((contract) => [contract.peerBotId, contract]),
    );
    const parentTokensUsed = input.parentTokensUsed ?? 0;
    const parentCostUsd = input.parentCostUsd ?? 0;

    if (teamConfig.pattern === "maker-checker") {
      const makerInput = input.legs[0]!;
      const checkerInput = input.checkerLeg ?? input.legs[1];
      if (checkerInput === undefined) {
        return yield* Effect.fail(
          new FleetDelegationError({
            code: "invalid-plan",
            message: `Pattern "maker-checker" requires a checker leg.`,
          }),
        );
      }

      const makerPrep = yield* prepareLeg(
        input.parentTaskId,
        input.parentBudget,
        input.parentPolicy,
        peersById,
        makerInput,
      );
      const makerOutcome = yield* input.executeLeg(
        makerPrep.prepared.brief,
        makerPrep.prepared.leg,
        makerPrep.prepared.contract,
      );
      const makerResult = yield* verifyOutcome(makerPrep.prepared, makerOutcome);

      const checkerPrep = yield* prepareLeg(
        input.parentTaskId,
        makerPrep.remainingAfter,
        input.parentPolicy,
        peersById,
        checkerInput,
      );
      const checkerOutcome = yield* input.executeLeg(
        checkerPrep.prepared.brief,
        checkerPrep.prepared.leg,
        checkerPrep.prepared.contract,
      );
      const checkerResult = yield* verifyOutcome(checkerPrep.prepared, checkerOutcome);

      const verdict = checkerResult.verification?.receiptVerdict ?? null;
      const checkerApproved =
        checkerResult.status === "completed" &&
        verdict !== null &&
        verdict !== "failed" &&
        verdict !== "abstained" &&
        verdict !== "ungrounded";

      if (!checkerApproved) {
        const detail = checkerResult.report?.summary ?? `checker status "${checkerResult.status}"`;
        return yield* Effect.fail(
          new FleetDelegationError({
            code: "checker-rejected",
            message: `Checker "${checkerResult.peerBotId}" rejected maker output: ${detail}`,
            delegationId: checkerResult.delegationId,
            peerBotId: checkerResult.peerBotId,
            verification: checkerResult.verification,
          }),
        );
      }

      const legs = [makerResult, checkerResult];
      return {
        pattern: teamConfig.pattern,
        status: "completed",
        legs,
        synthesizedSummary: makerResult.report?.summary ?? "",
        totals: computeTotals(parentTokensUsed, parentCostUsd, legs),
        remainingParentBudget: checkerPrep.remainingAfter,
      };
    }

    // Sequentially prepare & carve all legs up front so parallel fan-out cannot double-spend.
    const preparedLegs: PreparedLeg[] = [];
    let remainingBudget: DelegationBudget = input.parentBudget;
    for (const leg of input.legs) {
      const { prepared, remainingAfter } = yield* prepareLeg(
        input.parentTaskId,
        remainingBudget,
        input.parentPolicy,
        peersById,
        leg,
      );
      preparedLegs.push(prepared);
      remainingBudget = remainingAfter;
    }

    if (teamConfig.pattern === "fanout-synthesis") {
      const concurrency = teamConfig.maxParallelLegs ?? DEFAULT_MAX_PARALLEL_LEGS;
      const results = yield* Effect.forEach(
        preparedLegs,
        (prepared) =>
          input.executeLeg(prepared.brief, prepared.leg, prepared.contract).pipe(
            Effect.flatMap((outcome) => verifyOutcome(prepared, outcome)),
            Effect.catchAll((err) => {
              if (err.code === "execution-failed") {
                const failedLeg: FleetLegResult = {
                  delegationId: prepared.leg.delegationId,
                  peerBotId: prepared.leg.peerBotId,
                  verb: prepared.leg.verb,
                  status: "failed",
                  brief: prepared.brief,
                  tokensUsed: 0,
                  costUsd: 0,
                  error: err.message,
                };
                return Effect.succeed(failedLeg);
              }
              return Effect.fail(err);
            }),
          ),
        { concurrency },
      );

      const verifiedLegs = results.filter((r) => r.status === "completed");
      const failedLegs = results.filter((r) => r.status !== "completed");
      const status: FleetDelegationPlanResult["status"] =
        failedLegs.length === 0 ? "completed" : verifiedLegs.length === 0 ? "failed" : "partial";
      const synthesize = input.synthesize ?? defaultSynthesize;

      return {
        pattern: teamConfig.pattern,
        status,
        legs: results,
        synthesizedSummary: synthesize(verifiedLegs),
        totals: computeTotals(parentTokensUsed, parentCostUsd, results),
        remainingParentBudget: remainingBudget,
      };
    }

    // "router": sequential execution, fail-closed on any leg error or receipt mismatch.
    const results: FleetLegResult[] = [];
    for (const prepared of preparedLegs) {
      const outcome = yield* input.executeLeg(prepared.brief, prepared.leg, prepared.contract);
      const legResult = yield* verifyOutcome(prepared, outcome);
      results.push(legResult);
    }

    return {
      pattern: teamConfig.pattern,
      status: "completed",
      legs: results,
      synthesizedSummary: defaultSynthesize(results),
      totals: computeTotals(parentTokensUsed, parentCostUsd, results),
      remainingParentBudget: remainingBudget,
    };
  });
