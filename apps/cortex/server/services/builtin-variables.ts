/**
 * Built-in template variables: `{{date}}`, `{{time}}`, `{{datetime}}`, `{{weekday}}`, `{{timezone}}`,
 * `{{workspace}}` and `{{agentName}}`.
 *
 * Pure: the clock and the run context are injected, so every value is testable with a fixed instant.
 * A built-in is the LAST scope in the resolver chain (`resolve-template.ts`): an agent's own variable
 * definition, a supplied value and a global variable all win over it, and a global variable can never
 * take a built-in's name (`validateVariableInput`).
 */
import type { ScopeEntry, VariableScope } from "./resolve-template.js";

/** Names a global variable may not take: the built-in scope owns them. */
export const BUILTIN_VARIABLE_NAMES: readonly string[] = [
  "date",
  "time",
  "datetime",
  "weekday",
  "timezone",
  "workspace",
  "agentName",
];

/** Run context a built-in may read. Every field is optional: an absent one leaves its token unresolved. */
export interface BuiltinContext {
  /** The instant `{{date}}` and friends describe. */
  readonly now: Date;
  /** IANA timezone (`Europe/Berlin`). Default: the server's own. */
  readonly timezone?: string | undefined;
  /** The agent's workspace directory. */
  readonly workspace?: string | undefined;
  /** The agent's display name. */
  readonly agentName?: string | undefined;
}

/** The server's IANA timezone, or `UTC` when the runtime does not report one. */
export function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

const parts = (now: Date, timeZone: string): Record<string, string> =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "long",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );

/** Every built-in's value for `ctx` (names with no value are omitted). Falls back to the system timezone when `ctx.timezone` is invalid. */
export function builtinValues(ctx: BuiltinContext): Readonly<Record<string, string>> {
  let tz = ctx.timezone?.trim() || systemTimezone();
  let p: Record<string, string>;
  try {
    p = parts(ctx.now, tz);
  } catch {
    tz = systemTimezone();
    p = parts(ctx.now, tz);
  }
  const date = `${p.year}-${p.month}-${p.day}`;
  const time = `${p.hour}:${p.minute}`;
  return {
    date,
    time,
    datetime: `${date} ${time}`,
    weekday: p.weekday ?? "",
    timezone: tz,
    ...(ctx.workspace ? { workspace: ctx.workspace } : {}),
    ...(ctx.agentName ? { agentName: ctx.agentName } : {}),
  };
}

/** The built-in scope for `ctx`: the last link of the resolver's scope chain. */
export function builtinScope(ctx: BuiltinContext): VariableScope {
  const values = builtinValues(ctx);
  return {
    id: "builtin",
    lookup: (name): ScopeEntry | undefined => {
      const value = Object.hasOwn(values, name) ? values[name] : undefined;
      return value === undefined ? undefined : { value, type: "string" };
    },
  };
}
