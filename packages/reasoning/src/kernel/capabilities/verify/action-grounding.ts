/**
 * Verify capability: action grounding. Did a run whose task asks for a change
 * actually make one? (Coding-agent spike 2026-11-30, gap N1.)
 *
 * The rule itself lives in `@reactive-agents/core` (`contracts/action-grounding.ts`):
 * one copy, shared by this kernel gate and `rax-diagnose`, so the runtime
 * verdict and the post-hoc diagnosis cannot disagree. This module is the
 * kernel adapter: it maps the run's evidence (ledger, else steps) to core's
 * neutral `ActionToolResult` shape and keeps the kernel-facing signatures.
 *
 * Evidence: the run ledger is the authority (run-scoped, sees delegated
 * results). A ledger with no tool results falls back to the steps, skipping
 * guard-blocked observations (`GUARD_OBSERVATION_TAG`).
 *
 * Readers: the terminal mint (`sense/action-grounding-gate.ts`, behind the
 * `actionGrounding` harness switch). Pure, deterministic.
 */
import {
  judgeActionGrounding as judgeActionGroundingCore,
  tallyActionCalls as tallyActionCallsCore,
  type ActionGroundingVerdict,
  type ActionTally,
  type ActionToolResult,
} from "@reactive-agents/core";
import type { ReasoningStep } from "../../../types/index.js";
import { executedToolResults, type RunLedger } from "../../ledger/run-ledger.js";
import { GUARD_OBSERVATION_TAG } from "../../state/kernel-constants.js";

export {
  claimedChange,
  requestedChange,
  verifyCommandFailure,
  type ActionGroundingVerdict,
  type ActionTally,
  type VerifyCommandResult,
} from "@reactive-agents/core";

/**
 * The run's tool calls in core's neutral shape: the ledger's executed results
 * when it holds any, else the observation steps (guard warnings excluded; a
 * step carries no refusal flag).
 */
export function actionToolResults(
  steps: readonly ReasoningStep[],
  ledger?: RunLedger,
): ReadonlyArray<ActionToolResult> {
  const results = executedToolResults(ledger);
  if (results.length > 0) {
    return results.map((r) => ({
      toolName: r.toolName ?? "",
      success: r.success === true,
      ...(r.refused === true ? { refused: true } : {}),
    }));
  }
  const out: ActionToolResult[] = [];
  for (const s of steps) {
    if (s.type !== "observation" || s.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) continue;
    const r = s.metadata?.observationResult;
    if (r === undefined) continue;
    out.push({ toolName: r.toolName ?? "", success: r.success === true });
  }
  return out;
}

/** Tally the run's action calls (core's rule over {@link actionToolResults}). */
export function tallyActionCalls(steps: readonly ReasoningStep[], ledger?: RunLedger): ActionTally {
  return tallyActionCallsCore(actionToolResults(steps, ledger));
}

/**
 * Judge a run's final answer against its action evidence (core's rule).
 * `task` is the current turn's text, `answer` the run's final output.
 */
export function judgeActionGrounding(args: {
  readonly task: string;
  readonly answer: string;
  readonly steps: readonly ReasoningStep[];
  readonly ledger?: RunLedger;
}): ActionGroundingVerdict {
  return judgeActionGroundingCore({
    task: args.task,
    answer: args.answer,
    toolResults: actionToolResults(args.steps, args.ledger),
  });
}
