/**
 * A chat session bound to a saved agent ("Continue in chat" from a gateway or Lab
 * agent's run). The session's stored config starts as that agent's saved config,
 * so the chat agent is built by the same `buildCortexAgent` path every agent run
 * takes (pinned by `build-path-parity.test.ts`), with the chat-only switches
 * (approvals, strategy card, tool picks...) layered on top as overrides.
 *
 * Nothing here adds a second config model: the binding is one stored key,
 * `boundAgent`, beside the ordinary agent-config keys. Secrets stay as the saved
 * agent stores them (`{{secret.NAME}}` placeholders, MCP server ids); they are
 * revealed only when an MCP server is built, never written into the session.
 */

/** The saved agent a chat session is bound to. */
export interface BoundAgent {
  readonly agentId: string;
  readonly name: string;
}

/** A saved agent row, as much of it as binding needs (`GatewayAgentRow` satisfies it). */
export interface SavedAgentRecord {
  readonly agent_id: string;
  readonly name: string;
  /** The saved config as JSON. */
  readonly config: string;
}

/** Looks a saved agent up by id; `null` when it does not exist. */
export type SavedAgentLookup = (agentId: string) => SavedAgentRecord | null;

/**
 * Saved-agent keys with no chat meaning: the run prompt (the user types the chat
 * instead), the run label, and the gateway block (channels, access control and queue
 * belong to the channel host that runs the agent, never to a chat turn). `variables`
 * is kept: the chat resolves `{{tokens}}` from the agent's own defaults.
 */
const AGENT_ONLY_KEYS: ReadonlySet<string> = new Set(["prompt", "agentName", "gateway", "variableValues"]);

/** The binding stored on a session's config, or `undefined` for a plain chat (or a detached one). */
export function boundAgentOf(config: Readonly<Record<string, unknown>>): BoundAgent | undefined {
  const b = config.boundAgent;
  if (!b || typeof b !== "object" || Array.isArray(b)) return undefined;
  const { agentId, name } = b as { agentId?: unknown; name?: unknown };
  return typeof agentId === "string" && agentId !== "" ? { agentId, name: typeof name === "string" ? name : agentId } : undefined;
}

/** The saved config of an agent as an object; `undefined` when the stored JSON is not one. */
function savedConfigOf(saved: SavedAgentRecord): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(saved.config);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The session config for a chat bound to `saved`: its saved config (agent-only keys
 * removed), then the chat `overrides` the caller sent, then the binding. `undefined`
 * when the saved config cannot be read.
 */
export function chatConfigFromSavedAgent(
  saved: SavedAgentRecord,
  overrides: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  const base = savedConfigOf(saved);
  if (!base) return undefined;
  const config: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(base)) {
    if (!AGENT_ONLY_KEYS.has(k) && v !== undefined && v !== null) config[k] = v;
  }
  return { ...config, ...overrides, boundAgent: { agentId: saved.agent_id, name: saved.name } };
}
