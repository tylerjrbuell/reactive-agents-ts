import { MANAGE_AGENTS_TOOL_NAME, SPAWN_AGENTS_TOOL_NAME, SPAWN_AGENT_TOOL_NAME } from "@reactive-agents/tools";

/** The built-in tools that start a sub-agent. Only these count as a delegation call in telemetry. */
export const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set([SPAWN_AGENT_TOOL_NAME, SPAWN_AGENTS_TOOL_NAME]);

/**
 * Every built-in delegation tool: the spawn tools plus `manage-agents`, which
 * controls children but starts none. For tool-surface policy (inheritance,
 * read-only access, dropping unregistered delegation); not for telemetry.
 */
export const DELEGATION_TOOL_NAMES: ReadonlySet<string> = new Set([...SUBAGENT_TOOL_NAMES, MANAGE_AGENTS_TOOL_NAME]);

export function isSubagentCall(
  toolName: string,
  customAgentToolNames: readonly string[],
): boolean {
  return SUBAGENT_TOOL_NAMES.has(toolName) || customAgentToolNames.includes(toolName);
}
