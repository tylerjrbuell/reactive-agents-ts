// Builds one tool parameter's provider wire-schema entry. Extracted from
// think.ts (placement rule): think.ts delegates here. The projection itself is
// the tools package's `toParameterJsonSchema` (the one ToolParameter -> JSON
// schema path), so a field added to `ToolParameter` cannot drop here. This
// module only applies the compact-profile rule.

import { Effect } from "effect";
import { toParameterJsonSchema, type ParameterJsonSchema } from "@reactive-agents/tools";
import { estimateTokenCount, type TokenizerFamily } from "@reactive-agents/llm-provider";
import {
  compactToolDescription,
  toToolParameter,
  type CompactDescriptionMode,
  type ToolParamSchema,
  type ToolSchema,
} from "../attend/tool-formatting.js";
import { sanitizeToolName } from "../attend/context-utils.js";
import { META_TOOLS } from "../../state/kernel-constants.js";
import type { SchemaBudget } from "../../../assembly/capability.js";

/** How the active profile renders a tool on the wire (think.ts's `toWireTool` inputs). */
export interface WireToolProfile {
  /** Compact profiles ("names-only"/"names-and-types", the local tier) strip description prose. */
  readonly compactProfile: boolean;
  /** What a compact profile keeps of a description (`harness.compactCallConstraints`). */
  readonly compactMode: CompactDescriptionMode;
}

/**
 * The active profile's wire rule from its schema detail and the harness's
 * `compactCallConstraints`. One derivation for every reader of wire cost: the
 * schema budget (resolve-think-surface.ts) and the message limit
 * (assembly/stages/compact-history.ts).
 */
export function wireToolProfile(
  detail: "names-only" | "names-and-types" | "full" | undefined,
  compactCallConstraints: boolean | undefined,
): WireToolProfile {
  return {
    compactProfile: detail === "names-only" || detail === "names-and-types",
    compactMode: compactCallConstraints === true ? "constraints" : "none",
  };
}

/** One provider `tools:` entry, exactly as think.ts ships it. */
export interface WireTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

/**
 * The provider wire entry for one kernel tool schema under `profile`: the
 * sanitized name, the profile's description, and an object input schema built
 * by {@link buildWireParameterSchema}. Byte-identical to the entry think.ts's
 * `toWireTool` builds (pinned by tests/kernel/tool-schema-budget.test.ts), so
 * the schema budget bills what ships.
 */
export function toWireTool(ts: ToolSchema, profile: WireToolProfile): WireTool {
  return {
    name: sanitizeToolName(ts.name),
    description: profile.compactProfile ? compactToolDescription(ts, profile.compactMode) : ts.description,
    inputSchema: {
      type: "object" as const,
      properties: Object.fromEntries(
        (ts.parameters ?? []).map((p) => [p.name, buildWireParameterSchema(p, profile.compactProfile)]),
      ),
      required: (ts.parameters ?? []).filter((p) => p.required).map((p) => p.name),
    },
  };
}

/** True when a tool is a harness affordance, which native FC keeps off the wire (think.ts `baseWireToolSchemas`). */
export const isHarnessTool = (ts: ToolSchema): boolean =>
  ts.scope === "harness" || (ts.scope !== "domain" && META_TOOLS.has(ts.name));

/**
 * The schema budget's unit: one tool's wire entry for the active profile, in
 * tokens from the shared estimator (`estimateTokenCount`, the same arithmetic
 * the head-truncation guard bills the `tools:` array with). On native FC a
 * harness tool does not ship, so it costs 0. Memoized per schema object.
 */
export function wireSchemaCost(
  profile: WireToolProfile,
  options: { readonly tokenizerFamily?: TokenizerFamily; readonly nativeFC: boolean },
): SchemaBudget<ToolSchema>["cost"] {
  const memo = new WeakMap<ToolSchema, number>();
  return (ts) => {
    const known = memo.get(ts);
    if (known !== undefined) return known;
    const tokens = options.nativeFC && isHarnessTool(ts)
      ? 0
      : wireEntryTokens(toWireTool(ts, profile), options.tokenizerFamily);
    memo.set(ts, tokens);
    return tokens;
  };
}

/**
 * Estimated tokens of one wire entry as shipped: the shared estimator over its
 * JSON. The ONE per-tool cost function: the schema budget
 * ({@link wireSchemaCost}) and the per-call tool-schema manifest
 * (`context-attribution.ts`) both bill through it.
 */
export function wireEntryTokens(wire: WireTool, tokenizerFamily?: TokenizerFamily): number {
  return Effect.runSync(estimateTokenCount([{ role: "user", content: JSON.stringify(wire) }], tokenizerFamily));
}

/**
 * Build the wire JSON-schema fragment for a single tool parameter. Compact
 * profiles (the local tier) drop every `description` annotation, at every
 * depth of a verbatim MCP schema; type, properties, required, items, enum,
 * anyOf/oneOf and the validation keywords are always kept. Full-detail
 * profiles get the schema verbatim.
 */
export function buildWireParameterSchema(
  p: ToolParamSchema,
  compactProfile: boolean,
): Partial<ParameterJsonSchema> {
  const schema = toParameterJsonSchema(toToolParameter(p));
  if (!compactProfile) return schema;
  return stripDescriptions(schema) as Partial<ParameterJsonSchema>;
}

/** Keywords whose value is one subschema. */
const SUBSCHEMA_KEYS = new Set(["items", "additionalProperties", "not", "contains", "if", "then", "else", "propertyNames", "additionalItems", "unevaluatedItems", "unevaluatedProperties"]);
/** Keywords whose value is an array of subschemas. */
const SUBSCHEMA_LIST_KEYS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
/** Keywords whose value maps names to subschemas (a key named "description" there is a property, not an annotation). */
const SUBSCHEMA_MAP_KEYS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

type Json = unknown;

const isObject = (v: Json): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Drop the `description` annotation from a JSON schema and every subschema it
 * holds. Schema-aware: it walks only subschema positions, so a property named
 * `description` survives. No depth cap: a cap would cut the nested shape
 * (array of objects) the verbatim MCP schema exists to carry (2026-12-01:
 * nested descriptions were 37% of 34 Notion tools' wire chars).
 */
export function stripDescriptions(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(stripDescriptions);
  if (!isObject(schema)) return schema;
  const out: Record<string, Json> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "description") continue;
    if (SUBSCHEMA_KEYS.has(key)) out[key] = stripDescriptions(value);
    else if (SUBSCHEMA_LIST_KEYS.has(key) && Array.isArray(value)) out[key] = value.map(stripDescriptions);
    else if (SUBSCHEMA_MAP_KEYS.has(key) && isObject(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, stripDescriptions(sub)]));
    } else out[key] = value;
  }
  return out;
}
