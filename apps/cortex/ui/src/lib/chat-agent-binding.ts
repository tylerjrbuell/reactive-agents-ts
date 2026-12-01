/**
 * The saved agent a chat session is bound to ("Continue in chat" from a gateway or
 * Lab agent's run; server `chat-agent-binding.ts`). The binding is one key on the
 * session's stored config. Pure: the header reads it and Detach patches it.
 */

/** The agent a chat is bound to. */
export interface BoundAgent {
  readonly agentId: string;
  readonly name: string;
}

/** The binding on a session's stored config, or `undefined` for a plain (or detached) chat. */
export function boundAgentOf(config: Readonly<Record<string, unknown>> | undefined): BoundAgent | undefined {
  const b = config?.boundAgent;
  if (!b || typeof b !== "object" || Array.isArray(b)) return undefined;
  const { agentId, name } = b as { agentId?: unknown; name?: unknown };
  if (typeof agentId !== "string" || agentId === "") return undefined;
  return { agentId, name: typeof name === "string" && name.trim() !== "" ? name : agentId };
}

/** The config patch that detaches a chat from its agent; the rest of its config stays. */
export const DETACH_AGENT_PATCH: Readonly<Record<string, unknown>> = { boundAgent: null };
