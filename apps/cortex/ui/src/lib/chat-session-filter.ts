/**
 * Pure filter separating general `/chat` sessions from Bot-managed sessions
 * (Bot Home Chats and dynamic Bot Worker drill-in chats, which live under `/autonomics`).
 */

export interface ChatSessionFilterable {
  readonly agentConfig?: Readonly<Record<string, unknown>> | null;
}

/**
 * True when a chat session belongs to a Bot (its canonical Home Chat or a
 * dynamic subagent worker session) rather than the general `/chat` workspace.
 */
export function isBotManagedChatSession(session: ChatSessionFilterable): boolean {
  const cfg = session.agentConfig;
  if (!cfg || typeof cfg !== "object") return false;
  return (
    cfg.isBotHomeChat === true ||
    cfg.isBotWorkerChat === true ||
    (typeof cfg.botId === "string" && cfg.botId.trim().length > 0) ||
    (typeof cfg.workerId === "string" && cfg.workerId.trim().length > 0) ||
    (typeof cfg.parentBotId === "string" && cfg.parentBotId.trim().length > 0)
  );
}

/** Return only general `/chat` sessions, excluding Bot Home Chats and Bot Worker sessions. */
export function filterGeneralChatSessions<T extends ChatSessionFilterable>(sessions: readonly T[]): T[] {
  return sessions.filter((s) => !isBotManagedChatSession(s));
}
