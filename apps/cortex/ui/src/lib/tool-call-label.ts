/**
 * A readable label for the sub-agent control tool calls in a run trace.
 *
 * `manage-agents` takes `{ action, id?, ... }` and `spawn-agent` / `spawn-agents` take
 * `background: true` to start a child without waiting for it. The trace lists tool calls
 * generically (name plus raw arguments); this adds only the words that make these calls
 * legible: the action and child id, or "background". Every other tool returns `undefined`
 * so callers keep their generic line. Pure.
 */

import { isRecord } from "./gateway-api.js";
import { loopArgs } from "./tool-result-display.js";

/**
 * Delegation tool names, kept in this one module. Source of truth: `SUBAGENT_TOOL_NAMES` /
 * `DELEGATION_TOOL_NAMES` in `packages/runtime/src/subagent-telemetry.ts`. The framework does not
 * export them from a browser-safe entry (the runtime package is server-only), so Cortex mirrors
 * them here; a rename in the framework must be followed here.
 */
export const MANAGE_AGENTS_TOOL = "manage-agents";
export const SPAWN_AGENT_TOOL = "spawn-agent";
export const SPAWN_AGENTS_TOOL = "spawn-agents";

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** `args` as a plain record, or `undefined` when it is not an object. */
const recordOf = (args: unknown): Readonly<Record<string, unknown>> | undefined => (isRecord(args) ? args : undefined);

/** True when a spawn call (single or batch) asked for a background child. */
const spawnsInBackground = (a: Readonly<Record<string, unknown>>): boolean =>
  a.background === true ||
  (Array.isArray(a.agents) && a.agents.some((x) => recordOf(x)?.background === true)) ||
  (Array.isArray(a.tasks) && a.tasks.some((x) => recordOf(x)?.background === true));

/**
 * `manage-agents · steer <id>` or `spawn-agent · background`; `undefined` for any other tool
 * (or a `manage-agents` call with no readable action).
 */
export function subAgentToolLabel(toolName: string | undefined, args: unknown): string | undefined {
  const a = recordOf(args);
  if (toolName === MANAGE_AGENTS_TOOL) {
    const action = a ? str(a.action) : undefined;
    if (action === undefined) return undefined;
    const id = str(a?.id);
    return `${MANAGE_AGENTS_TOOL} · ${action}${id ? ` ${id}` : ""}`;
  }
  if ((toolName === SPAWN_AGENT_TOOL || toolName === SPAWN_AGENTS_TOOL) && a && spawnsInBackground(a)) {
    return `${toolName} · background`;
  }
  return undefined;
}

/**
 * Clean, human-readable label for a running tool summary pill in the chat
 * transcript: uses {@link subAgentToolLabel} for delegation tools
 * (`manage-agents` / `spawn-agent` / `spawn-agents`) and {@link loopArgs}
 * (`key=value` pairs with secrets redacted, never raw JSON braces) for all
 * other tools.
 */
export function runningToolLabel(toolName: string | undefined, args: unknown): string {
  const subLabel = subAgentToolLabel(toolName, args);
  if (subLabel !== undefined) return subLabel;
  return loopArgs(args);
}
