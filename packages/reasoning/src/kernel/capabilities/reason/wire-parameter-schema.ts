// Builds one tool parameter's provider wire-schema entry. Extracted from
// think.ts (placement rule): think.ts delegates here. The projection itself is
// the tools package's `toParameterJsonSchema` (the one ToolParameter -> JSON
// schema path), so a field added to `ToolParameter` cannot drop here. This
// module only applies the compact-profile rule.

import { toParameterJsonSchema, type ParameterJsonSchema } from "@reactive-agents/tools";
import { toToolParameter, type ToolParamSchema } from "../attend/tool-formatting.js";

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
