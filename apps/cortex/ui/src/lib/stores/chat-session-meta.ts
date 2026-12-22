import type { ChatSession } from "./chat-types.js";

/**
 * Extract pure `ChatSession` metadata fields from a full session response
 * (stripping transient turn/activeTurn payloads) and upsert into the sessions list.
 */
export function upsertChatSessionMeta(
  sessions: readonly ChatSession[],
  incoming: Pick<
    ChatSession,
    "sessionId" | "name" | "agentConfig" | "mode" | "createdAt" | "lastUsedAt" | "totals" | "todo" | "documentFailures" | "pendingApprovals" | "pendingInteractions"
  >,
): ChatSession[] {
  const meta: ChatSession = {
    sessionId: incoming.sessionId,
    name: incoming.name,
    agentConfig: incoming.agentConfig ?? {},
    ...(incoming.mode !== undefined ? { mode: incoming.mode } : {}),
    createdAt: incoming.createdAt,
    lastUsedAt: incoming.lastUsedAt,
    ...(incoming.totals !== undefined ? { totals: incoming.totals } : {}),
    ...(incoming.todo !== undefined ? { todo: incoming.todo } : {}),
    ...(incoming.documentFailures !== undefined ? { documentFailures: incoming.documentFailures } : {}),
    ...(incoming.pendingApprovals !== undefined ? { pendingApprovals: incoming.pendingApprovals } : {}),
    ...(incoming.pendingInteractions !== undefined ? { pendingInteractions: incoming.pendingInteractions } : {}),
  };
  const idx = sessions.findIndex((s) => s.sessionId === meta.sessionId);
  if (idx === -1) return [...sessions, meta];
  return sessions.map((s, i) => (i === idx ? { ...s, ...meta } : s));
}

/**
 * Optimistically merge an `agentConfig` patch into the matching session entry so
 * quick-bar controls (such as Tool Posture) update immediately without waiting on
 * a full `GET /api/chat/sessions` round-trip.
 */
export function patchChatSessionMeta(
  sessions: readonly ChatSession[],
  sessionId: string,
  patch: Record<string, unknown>,
): ChatSession[] {
  return sessions.map((s) =>
    s.sessionId === sessionId
      ? {
          ...s,
          agentConfig: {
            ...(s.agentConfig ?? {}),
            ...patch,
          },
        }
      : s,
  );
}
