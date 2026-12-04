/**
 * Capability guard for "Continue in chat" from a run Cortex did not start.
 *
 * A run reported by an external process (anything that can post to ingest) carries a config
 * snapshot nobody in this desk vetted. Copying it into a chat would hand the one-click chat
 * shell access, extra directories, saved MCP servers (matched by name, so with their saved
 * credentials) and a foreign system prompt. So `POST /api/chat/sessions` with a `runId` that
 * is not a Cortex-started run drops those capability-widening groups unless the body sets
 * `confirmExternalRunCapabilities: true` (the UI sets it only after the user confirms a list
 * of the groups). The server enforces it; the UI's own withholding is a courtesy.
 */

/** One capability-widening group: a label for the user and the chat body keys it owns. */
export interface CapabilityGroup {
  readonly label: string;
  readonly keys: readonly string[];
}

/** Body keys an external run may not grant a chat without explicit confirmation. */
export const EXTERNAL_RUN_CAPABILITY_GROUPS: readonly CapabilityGroup[] = [
  { label: "terminal", keys: ["terminalTools", "terminalShellAdditionalCommands", "terminalShellAllowedCommands", "terminalShellOptions"] },
  { label: "workspace", keys: ["workspace", "additionalRoots"] },
  { label: "MCP servers", keys: ["mcpServerIds"] },
  { label: "system prompt", keys: ["systemPrompt"] },
  // Raw framework config, custom agent tools and dynamic sub-agents can each carry the groups above.
  { label: "advanced config", keys: ["rawConfig", "agentTools", "dynamicSubAgents"] },
];

/** The body with unconfirmed capability groups removed, and the labels of the groups dropped. */
export interface GuardedBody<T> {
  readonly body: T;
  readonly withheld: readonly string[];
}

const isSet = (v: unknown): boolean => {
  if (v === undefined || v === null || v === false || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v as object).length > 0;
  return true;
};

/**
 * Drop the capability groups of an external run's chat body.
 *
 * @param body - The create body (any `agentId` binding is handled by the caller: a saved agent is Cortex's own).
 * @param confirmed - `confirmExternalRunCapabilities` from the body.
 */
export function guardExternalRunBody<T extends object>(body: T, confirmed: boolean): GuardedBody<T> {
  if (confirmed) return { body, withheld: [] };
  const rec: Record<string, unknown> = { ...(body as Readonly<Record<string, unknown>>) };
  const withheld: string[] = [];
  for (const g of EXTERNAL_RUN_CAPABILITY_GROUPS) {
    let dropped = false;
    for (const k of g.keys) {
      if (isSet(rec[k])) dropped = true;
      delete rec[k];
    }
    if (dropped) withheld.push(g.label);
  }
  return { body: rec as T, withheld };
}
