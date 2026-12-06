// apps/cortex/ui/src/lib/chat-pressure-context.ts
/**
 * One `ContextPressure` stream event as the chat turn's context reading. The window rule
 * (confirmed, guessed, or a guess the prompt already disproved) lives in ui-core
 * `pressureWindowOf`; this only shapes Cortex's `ChatContext`.
 */
import { pressureWindowOf, type ContextPressure } from "@reactive-agents/ui-core";
import type { ChatContext } from "./stores/chat-store.js";

/**
 * The turn's context reading from a pressure event. A guessed window is kept and marked
 * `windowEstimated`; a disproven guess (the prompt filled it) leaves tokens only, so the
 * meter never reads "100% of a guess".
 */
export function contextOfPressure(event: Omit<ContextPressure, "_tag">): ChatContext {
  const { tokensUsed, utilizationPct, level } = event;
  const w = pressureWindowOf(event);
  if (!w) return { tokensUsed };
  return { tokensUsed, windowTokens: w.tokens, utilizationPct, level, ...(w.estimated ? { windowEstimated: true } : {}) };
}
