/**
 * The iteration figures a chat turn's footer and budget-stop note print. They come from the run's
 * terminal `metadata.iterations` (model calls spent, cap-true across approval-resume legs) and the
 * cap the stream reported, never from the turn's `steps` (the reasoning step count) or from the
 * number of loop rows drawn (per leg). Wording lives in ui-core `iterationsLabel`.
 */
import type { IterationCount } from "@reactive-agents/ui-core";
import type { ChatTurn } from "./stores/chat-store.js";

/** The reported count and cap of a turn; empty when the turn carries none (a reloaded turn). */
export function iterationCountOfTurn(turn: Pick<ChatTurn, "iterations" | "maxIterations"> | undefined): IterationCount {
  return {
    ...(turn?.iterations !== undefined ? { iterations: turn.iterations } : {}),
    ...(turn?.maxIterations !== undefined ? { maxIterations: turn.maxIterations } : {}),
  };
}
