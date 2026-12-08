/**
 * A readable label for the sub-agent control tool calls in a run trace.
 *
 * `manage-agents` takes `{ action, id?, ... }` and `spawn-agent` / `spawn-agents` take
 * `background: true` to start a child without waiting for it. The trace lists tool calls
 * generically (name plus raw arguments); this adds only the words that make these calls
 * legible: the action and child id, or "background". Every other tool returns `undefined`
 * so callers keep their generic line. Pure.
 */

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** `args` as a plain record, or `undefined` when it is not an object. */
const recordOf = (args: unknown): Readonly<Record<string, unknown>> | undefined =>
  args !== null && typeof args === "object" && !Array.isArray(args) ? (args as Readonly<Record<string, unknown>>) : undefined;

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
  if (toolName === "manage-agents") {
    const action = a ? str(a.action) : undefined;
    if (action === undefined) return undefined;
    const id = str(a?.id);
    return `manage-agents · ${action}${id ? ` ${id}` : ""}`;
  }
  if ((toolName === "spawn-agent" || toolName === "spawn-agents") && a && spawnsInBackground(a)) {
    return `${toolName} · background`;
  }
  return undefined;
}
