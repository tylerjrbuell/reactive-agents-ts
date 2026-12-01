import type { VariableDef, VariableType } from "../types/agent-config.js";

const TYPES: ReadonlySet<string> = new Set<VariableType>(["string", "number", "enum", "multiline"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One variable from its loose stored shape; undefined when it has no usable name. */
function variableOf(name: unknown, raw: unknown, fallbackRequired: boolean): VariableDef | undefined {
  if (typeof name !== "string" || name.trim() === "") return undefined;
  const o = isRecord(raw) ? raw : {};
  const prim = typeof raw === "string" || typeof raw === "number" ? raw : undefined;
  const def = prim ?? (typeof o.default === "string" || typeof o.default === "number" ? o.default : undefined);
  const type: VariableType = typeof o.type === "string" && TYPES.has(o.type) ? (o.type as VariableType) : typeof prim === "number" ? "number" : "string";
  return {
    name,
    type,
    required: typeof o.required === "boolean" ? o.required : fallbackRequired,
    ...(typeof o.description === "string" ? { description: o.description } : {}),
    ...(def !== undefined ? { default: def } : {}),
    ...(Array.isArray(o.enumValues) ? { enumValues: o.enumValues.filter((x): x is string => typeof x === "string") } : {}),
    ...(typeof o.secret === "boolean" ? { secret: o.secret } : {}),
  };
}

/**
 * The one coercion for a saved or imported agent's `variables`: whatever was stored becomes a
 * `VariableDef[]`. An array keeps its usable entries (a name is required; the rest defaults to a
 * required string), a record becomes one optional entry per key (a string or number value is the
 * default), anything else (null, a string, a number) is empty. Idempotent. Every config loader
 * (`hydrateAgentConfig`, `builderConfigFromAgent`) runs it, so no consumer needs its own guard.
 */
export function normalizeVariables(raw: unknown): VariableDef[] {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => {
      const v = isRecord(item) ? variableOf(item.name, item, true) : undefined;
      return v ? [v] : [];
    });
  }
  if (isRecord(raw)) {
    return Object.entries(raw).flatMap(([name, value]) => {
      const v = variableOf(name, value, false);
      return v ? [v] : [];
    });
  }
  return [];
}
