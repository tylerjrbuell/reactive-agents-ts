import type { setChatTodo } from "./chat-queries.js";

type Database = Parameters<typeof setChatTodo>[0];

/**
 * Tool names a chat session carries into its next turn (`AgentSession.carriedTools()`): the tools
 * earlier turns discovered or used. Stored as a JSON string array in
 * `cortex_chat_sessions.carried_tools_json` and handed back as `initialCarriedTools` when the
 * session is rebuilt (restart, eviction), so the rebuilt session's first run still sees them. The
 * framework owns the meaning (order, the newest-20 cap, pruning names a run may not use); Cortex only
 * stores the list.
 */

/** The session's stored carried tool names; empty for none, a legacy row (NULL) or a corrupt value. */
export function getChatCarriedTools(db: Database, sessionId: string): string[] {
  const row = db.prepare(`SELECT carried_tools_json FROM cortex_chat_sessions WHERE session_id = ?`).get(sessionId) as
    | { carried_tools_json: string | null }
    | undefined;
  if (!row?.carried_tools_json) return [];
  try {
    const raw: unknown = JSON.parse(row.carried_tools_json);
    return Array.isArray(raw) ? raw.filter((n): n is string => typeof n === "string" && n !== "") : [];
  } catch {
    return [];
  }
}

/** Replace the session's carried tool names (an empty list stores NULL). */
export function setChatCarriedTools(db: Database, sessionId: string, names: readonly string[]): void {
  db.prepare(`UPDATE cortex_chat_sessions SET carried_tools_json = ? WHERE session_id = ?`).run(
    names.length > 0 ? JSON.stringify(names) : null,
    sessionId,
  );
}

/** The session's stored activated skill names; empty for none, a legacy row (NULL) or a corrupt value. */
export function getChatActivatedSkills(db: Database, sessionId: string): string[] {
  const row = db.prepare(`SELECT activated_skills_json FROM cortex_chat_sessions WHERE session_id = ?`).get(sessionId) as
    | { activated_skills_json: string | null }
    | undefined;
  if (!row?.activated_skills_json) return [];
  try {
    const raw: unknown = JSON.parse(row.activated_skills_json);
    return Array.isArray(raw) ? raw.filter((n): n is string => typeof n === "string" && n !== "") : [];
  } catch {
    return [];
  }
}

/** Replace the session's carried activated skill names (an empty list stores NULL). */
export function setChatActivatedSkills(db: Database, sessionId: string, names: readonly string[]): void {
  db.prepare(`UPDATE cortex_chat_sessions SET activated_skills_json = ? WHERE session_id = ?`).run(
    names.length > 0 ? JSON.stringify(names) : null,
    sessionId,
  );
}
