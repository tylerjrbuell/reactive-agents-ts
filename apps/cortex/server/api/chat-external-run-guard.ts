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

/**
 * The only agent-config keys an external run may carry into a chat unconfirmed. This is an allowlist:
 * a new builder option is withheld until someone decides it is safe, so the guard cannot go stale.
 */
export const EXTERNAL_RUN_SAFE_CONFIG_KEYS: readonly string[] = ["provider", "model", "maxIterations", "strategy"];

/**
 * Body keys that are not agent config: the session's name, seed, run link, saved-agent binding, the
 * confirm flag itself and plain chat switches that grant nothing. Everything else not in
 * {@link EXTERNAL_RUN_SAFE_CONFIG_KEYS} is withheld (`agentControl*` widens what the chat may do, so it is withheld too).
 */
const NON_CONFIG_BODY_KEYS: readonly string[] = [
  "name",
  "runId",
  "seedTurns",
  "agentId",
  "boundAgent",
  "confirmExternalRunCapabilities",
  "autoName",
  "enableTools",
  "streamReasoningSteps",
  "environmentUpdates",
  "traceRuns",
];

/** Label for a withheld key that belongs to no named group. */
export const OTHER_SETTINGS_LABEL = "other settings";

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
  // Allowlist: any other config key goes, and counts as withheld whenever the reporter sent it
  // (even `askBeforeRiskyTools: false`, which is a loosening that isSet() would read as "unset").
  const keep = new Set([...EXTERNAL_RUN_SAFE_CONFIG_KEYS, ...NON_CONFIG_BODY_KEYS]);
  let otherDropped = false;
  for (const k of Object.keys(rec)) {
    if (keep.has(k)) continue;
    if (rec[k] !== undefined && rec[k] !== null) otherDropped = true;
    delete rec[k];
  }
  if (otherDropped) withheld.push(OTHER_SETTINGS_LABEL);
  return { body: rec as T, withheld };
}
