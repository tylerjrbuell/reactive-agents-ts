// File: src/strategies/planning/prior-turns.ts
/**
 * Prior chat turns for a strategy's direct (non-kernel) planner call.
 *
 * A kernel pass takes the structured `initialMessages` seed as is. The planner
 * call goes through the structured-output pipeline, which sends one user prompt
 * and has no message seam, so the earlier turns ride the planner's system
 * prompt as a labeled reference block.
 *
 * The seed's trailing user message is the current task (the planner's goal), not
 * history, so it is dropped. A seed with no earlier turns leaves the prompt
 * byte-identical.
 */
import { contentText } from "@reactive-agents/core";
import type { KernelMessage } from "../../kernel/state/kernel-message.js";

/** Earlier user and assistant turns as `User:` / `Assistant:` lines; "" when none. */
export const priorTurnsText = (seed: readonly KernelMessage[] | undefined): string => {
  if (seed === undefined || seed.length === 0) return "";
  const earlier = seed[seed.length - 1]!.role === "user" ? seed.slice(0, -1) : seed;
  return earlier
    .flatMap((m) => {
      if (m.role === "tool_result") return [];
      const text = contentText(m.content).trim();
      return text.length === 0 ? [] : [`${m.role === "user" ? "User" : "Assistant"}: ${text}`];
    })
    .join("\n");
};

/**
 * The earlier turns of a seed as `sessionTurn`-marked kernel messages, for a
 * sub-kernel that runs its own task after them; undefined when there are none.
 */
export const priorSessionMessages = (seed: readonly KernelMessage[] | undefined): readonly KernelMessage[] | undefined => {
  if (seed === undefined || seed.length === 0) return undefined;
  const earlier = seed[seed.length - 1]!.role === "user" ? seed.slice(0, -1) : seed;
  return earlier.length === 0 ? undefined : earlier.map((m) => ({ ...m, sessionTurn: true as const }));
};

/** Earlier user and assistant turns as plain chat messages (text only), for a direct model call. */
export const priorChatMessages = (
  seed: readonly KernelMessage[] | undefined,
): readonly { readonly role: "user" | "assistant"; readonly content: string }[] =>
  (priorSessionMessages(seed) ?? []).flatMap((m) => {
    if (m.role === "tool_result") return [];
    const text = contentText(m.content).trim();
    return text.length === 0 ? [] : [{ role: m.role, content: text }];
  });

/** `prompt` followed by the earlier turns; `prompt` itself when there are none. */
export const withPriorTurns = (prompt: string, seed: readonly KernelMessage[] | undefined): string => {
  const turns = priorTurnsText(seed);
  return turns.length === 0 ? prompt : `${prompt}\n\nEarlier in this conversation (context for the task):\n${turns}`;
};
