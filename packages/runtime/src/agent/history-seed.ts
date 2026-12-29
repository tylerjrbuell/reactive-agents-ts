import type { KernelMessage } from "@reactive-agents/reasoning";
import type { ChatMessage } from "../chat.js";
import { healShapedAssistantTurns } from "../chat/history-hygiene.js";

/**
 * Already-windowed chat `history` as the structured seed the kernel takes: one
 * `sessionTurn`-marked user/assistant message per prior turn, in order, with
 * shaped (failed tool-call) assistant turns healed away.
 *
 * The marker is what keeps the kernel from taking the first seeded user turn
 * as the goal: the current turn is appended from the task input at seed time
 * (`reasoning-think.ts`), so there is never a double current turn. Empty when
 * there is no history.
 */
export function historyToSessionMessages(history?: readonly ChatMessage[]): readonly KernelMessage[] {
  if (!history || history.length === 0) return [];
  return healShapedAssistantTurns(history).map(
    (m): KernelMessage => ({ role: m.role, content: m.content, sessionTurn: true }),
  );
}
