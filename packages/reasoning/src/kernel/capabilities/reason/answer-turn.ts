/**
 * Think phase — the exit gate's answer turn.
 *
 * When the exit gate denies a soft exit once and every outstanding item is
 * answer-shaped, it stamps the denial with `answerTurnAt` = the run's LLM-call
 * count (`exit-gate.ts`). Tools, prompt context, and `systemPrompt` stay live
 * so no evidence is dropped and no tool calls are silently refused.
 */
import { emitHarnessSignalInjected } from "../../utils/diagnostics.js";
import type { KernelState } from "../../state/kernel-state.js";
import type { PendingGuidance } from "../../state/guidance-channel.js";
import { lastExitGateRecord } from "../../loop/exit-gate.js";
import { ANSWER_TURN_REASK_INSTRUCTION } from "./unresolved-tool-call.js";

/** True when this think call immediately follows an exit-gate answer-turn denial. */
export function answerTurnPending(state: KernelState): boolean {
  const record = lastExitGateRecord(state.steps);
  return (
    record?.gateDecision === "deny-once" &&
    record.answerTurnAt !== undefined &&
    record.answerTurnAt === (state.llmCalls ?? 0)
  );
}

/** Guidance rendered on the exit gate's answer turn. */
export function guidanceForAnswerTurn(g: PendingGuidance, reasked = false): PendingGuidance {
  return {
    ...(g.qualityGateHint ? { qualityGateHint: g.qualityGateHint } : {}),
    ...(reasked ? { errorRecovery: ANSWER_TURN_REASK_INSTRUCTION } : {}),
    ...(g.environmentUpdate ? { environmentUpdate: g.environmentUpdate } : {}),
    ...(g.pendingSignals ? { pendingSignals: g.pendingSignals } : {}),
  };
}

/** Trace event for the exit-gate answer turn (tools and evidence kept live). */
export const emitAnswerTurn = (state: KernelState) =>
  emitHarnessSignalInjected({
    taskId: state.taskId,
    iteration: state.iteration,
    signalKind: "redirect",
    origin: "exit-gate-answer-turn",
    content: "answer turn: exit gate denied once (tools and evidence kept live)",
    metadata: { kind: "answer-turn", llmCalls: state.llmCalls ?? 0 },
  });
