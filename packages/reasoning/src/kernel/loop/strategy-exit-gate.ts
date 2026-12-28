/**
 * strategy-exit-gate.ts — strategy-level explicit-contract exit gate.
 *
 * Judges a strategy's SATISFIED claim against declared required tools and the
 * compiled RunContract via `judgeStrategyDelivery` and `disposeExit`.
 */
import { Effect } from "effect";
import type { RunContract } from "../contract/run-contract.js";
import {
  evaluateTerminalGate,
  PLAN_EXECUTE_SATISFIED,
  REFLEXION_SATISFIED,
} from "../capabilities/decide/terminal-gate.js";
import {
  judgeStrategyDelivery,
  type StrategyDeliveryEvidence,
} from "../capabilities/verify/strategy-delivery.js";
import { emitGuardFired } from "../utils/diagnostics.js";
import { disposeExit, type ExitGateDecision } from "./exit-gate.js";
import { MIN_MODEL_SYNTHESIS_LENGTH } from "./runner-helpers/deliverable.js";
import type { DeliverableDecision } from "./runner-helpers/deliverable-decision.js";

export { UNFINISHED_HEADER, unfinishedBlock } from "./exit-gate.js";

export const STRATEGY_DELIVERY_GATE = "strategy_delivery_gate";

export type GatedStrategy = "plan-execute" | "reflexion";

const SATISFIED_REASON: Record<GatedStrategy, string> = {
  "plan-execute": PLAN_EXECUTE_SATISFIED,
  reflexion: REFLEXION_SATISFIED,
};

export interface StrategyGroundingVerdict {
  readonly verdict: "accept" | "redirect" | "abstain";
  readonly missing: readonly string[];
}

export function evaluateStrategyGrounding(args: {
  readonly strategy: GatedStrategy;
  readonly satisfied: boolean;
  readonly requiredTools: readonly string[] | undefined;
  readonly completedToolNames: ReadonlySet<string>;
  readonly redirectsSoFar: number;
}): StrategyGroundingVerdict {
  if (!args.satisfied) return { verdict: "accept", missing: [] };
  const gate = evaluateTerminalGate({
    terminatedBy: SATISFIED_REASON[args.strategy],
    requiredTools: args.requiredTools ?? [],
    coveredTools: args.completedToolNames,
    hasSubstantiveGrounding: true,
    redirectsSpent: { grounding: 0, coverage: args.redirectsSoFar, checker: 0 },
    coverageExhaustionPolicy: "abstain",
    buildGroundingGuidance: () => "",
    buildCoverageGuidance: (missing) => missing.join(", "),
  });
  if (gate.decision === "accept") return { verdict: "accept", missing: [] };
  return { verdict: gate.decision, missing: gate.missing };
}

export function disposeStrategyExit(args: {
  readonly outstanding: readonly string[];
  readonly hasMaterial: boolean;
  readonly deniedBefore: boolean;
  readonly roomForOneMore: boolean;
}): ExitGateDecision {
  return disposeExit({
    kind: "soft",
    outstanding: args.outstanding,
    hasMaterial: args.hasMaterial,
    deniedBefore: args.deniedBefore,
    iteration: 0,
    llmCalls: 0,
    maxIterations: args.roomForOneMore ? 2 : 1,
  });
}

export function strategyHasMaterial(evidence: StrategyDeliveryEvidence): boolean {
  if (evidence.steps.some((s) => s.type === "observation" && s.metadata?.observationResult?.success === true)) {
    return true;
  }
  return (evidence.output ?? "").trim().length >= MIN_MODEL_SYNTHESIS_LENGTH;
}

export function strategyRepairGuidance(outstanding: readonly string[]): string {
  return (
    `The goal is not met yet. Still outstanding:\n${outstanding.map((o) => `- ${o}`).join("\n")}\n` +
    "Add steps that do exactly these now, using the results you already have. Do not declare the goal met until they are done."
  );
}

export type StrategyExitResult =
  | { readonly _tag: "accept"; readonly decision: DeliverableDecision }
  | { readonly _tag: "repair"; readonly guidance: string; readonly outstanding: readonly string[] }
  | { readonly _tag: "handoff"; readonly outstanding: readonly string[]; readonly decision: DeliverableDecision }
  | { readonly _tag: "accept-with-failure"; readonly outstanding: readonly string[]; readonly decision: DeliverableDecision }
  | { readonly _tag: "redirect"; readonly missing: readonly string[] }
  | { readonly _tag: "abstain"; readonly missing: readonly string[] };

export interface StrategyExitProposal {
  readonly strategy: GatedStrategy;
  readonly contract: RunContract;
  readonly evidence: StrategyDeliveryEvidence;
  readonly deniedBefore: boolean;
  readonly roomForOneMore: boolean;
  readonly taskId: string;
  readonly iteration: number;
  readonly hasMaterial?: boolean;
  readonly toolGrounding?: {
    readonly requiredTools: readonly string[] | undefined;
    readonly completedToolNames: ReadonlySet<string>;
    readonly redirectsSoFar: number;
  };
}

const OUTCOME: Record<"repair" | "handoff" | "accept-with-failure", "block" | "terminate"> = {
  repair: "block",
  handoff: "terminate",
  "accept-with-failure": "terminate",
};

export function proposeStrategyExit(
  args: StrategyExitProposal,
): Effect.Effect<StrategyExitResult, never, never> {
  return Effect.gen(function* () {
    if (args.toolGrounding !== undefined) {
      const grounded = evaluateStrategyGrounding({ strategy: args.strategy, satisfied: true, ...args.toolGrounding });
      if (grounded.verdict !== "accept") return { _tag: grounded.verdict, missing: grounded.missing };
    }
    const judgment = judgeStrategyDelivery(args.contract, args.evidence, { phase: "pre-synthesis" });
    const outstanding = judgment.outstanding;
    const gateDecision = disposeStrategyExit({
      outstanding,
      hasMaterial: args.hasMaterial ?? strategyHasMaterial(args.evidence),
      deniedBefore: args.deniedBefore,
      roomForOneMore: args.roomForOneMore,
    });
    if (gateDecision === "accept" && outstanding.length === 0) {
      return { _tag: "accept", decision: judgment.decision };
    }
    const tag = gateDecision === "deny-once" ? "repair" : gateDecision === "handoff" ? "handoff" : "accept-with-failure";
    yield* emitGuardFired({
      taskId: args.taskId,
      iteration: args.iteration,
      guard: STRATEGY_DELIVERY_GATE,
      outcome: OUTCOME[tag],
      reason: "strategy_delivery_unmet",
      metadata: { strategy: args.strategy, gateDecision, outstanding },
    });
    if (tag === "repair") return { _tag: "repair", guidance: strategyRepairGuidance(outstanding), outstanding };
    const decision: DeliverableDecision = {
      ...judgment.decision,
      exitGate: { proposedBy: args.strategy, gateDecision, outstanding, handoffSynthesis: false },
    };
    return { _tag: tag, outstanding, decision };
  });
}
