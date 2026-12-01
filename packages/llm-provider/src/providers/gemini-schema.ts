// Gemini function-declaration schema sanitizer.
//
// `toGeminiTools` sends tool schemas as `parameters`, which Gemini parses as
// its OpenAPI-subset `Schema` message, not as JSON Schema. Any keyword outside
// that message fails the whole request with HTTP 400 (`Unknown name
// "propertyNames" at 'tools[0].function_declarations[2].parameters...'`,
// Notion hosted MCP, 2026-12-01 tool-schema-allocator ablation). So the
// sanitizer keeps an allowlist of the Schema fields instead of a denylist of
// the keywords seen so far: the next unknown keyword from some MCP server is
// dropped instead of breaking every turn.
//
// Translations that keep meaning: `oneOf` -> `anyOf` (Gemini reads oneOf as
// anyOf), string `const` -> one-value `enum`, `allOf` merged into its node,
// `type: "null"` -> `nullable`, `type`/`properties`/`required`/`items` next to
// a union pushed into its branches (the SDK refuses `type` beside `anyOf`, and
// Gemini allows `properties` only on an OBJECT node), `required` pruned to
// names that exist in `properties` (Gemini rejects an undefined required
// property). The OBJECT-only `properties` rule surfaced in a live call with
// the 40 Notion tools (notion-create-comment rich_text items, 2026-12-01).
// A root `$schema` is dropped too: with it the SDK would route the schema to
// `parametersJsonSchema`, a different keyword set. `additionalProperties` is
// dropped here because the SDK drops it from `parameters` anyway.

import type { ToolJSONSchema } from "../schema-utils.js";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Fields of Gemini's function-declaration `Schema` message (v1beta API
 * reference). Everything else is dropped. `properties`, `items` and `anyOf`
 * hold sub-schemas and are sanitized recursively.
 */
const GEMINI_SCHEMA_FIELDS: ReadonlySet<string> = new Set([
  "type",
  "format",
  "title",
  "description",
  "nullable",
  "enum",
  "maxItems",
  "minItems",
  "properties",
  "required",
  "minProperties",
  "maxProperties",
  "minLength",
  "maxLength",
  "pattern",
  "example",
  "anyOf",
  "propertyOrdering",
  "default",
  "items",
  "minimum",
  "maximum",
]);

/** Fold `allOf` branches into `node`: properties merged, required unioned, other keys kept first-wins. */
const mergeAllOf = (node: Record<string, unknown>): Record<string, unknown> => {
  const { allOf, ...rest } = node;
  if (!Array.isArray(allOf)) return rest;
  const merged: Record<string, unknown> = { ...rest };
  for (const branch of allOf) {
    if (!isRecord(branch)) continue;
    const flat = mergeAllOf(branch);
    for (const [key, value] of Object.entries(flat)) {
      if (key === "properties" && isRecord(value)) {
        merged.properties = { ...(isRecord(merged.properties) ? merged.properties : {}), ...value };
      } else if (key === "required" && Array.isArray(value)) {
        const prior = Array.isArray(merged.required) ? merged.required : [];
        merged.required = [...new Set([...prior, ...value])];
      } else if (!(key in merged)) {
        merged[key] = value;
      }
    }
  }
  return merged;
};

/** Keywords that describe one branch's shape; Gemini refuses them beside `anyOf`. */
const BRANCH_KEYS = ["type", "properties", "required", "items"] as const;

/**
 * Push `type`/`properties`/`required`/`items` sitting beside a union into its
 * branches. Gemini allows `properties` only on an OBJECT node, and the SDK
 * refuses `type` together with `anyOf`, so `allOf: [{type: object, properties},
 * {anyOf: [...]}]` (Notion rich_text items) must become one union of complete
 * objects. Object keywords go only to object branches, `items` only to array
 * branches; a branch's own keywords win.
 */
const distributeIntoUnion = (node: Record<string, unknown>): Record<string, unknown> => {
  const unionKey = Array.isArray(node.anyOf) ? "anyOf" : "oneOf";
  const union: unknown = node[unionKey];
  if (!Array.isArray(union) || !BRANCH_KEYS.some((k) => node[k] !== undefined)) return node;
  const { type, properties, required, items, ...rest } = node;
  rest[unionKey] = union.filter(isRecord).map((raw) => {
    const branch = mergeAllOf(raw);
    const effective = branch.type ?? type;
    const out: Record<string, unknown> = { ...branch };
    if (effective !== undefined) out.type = effective;
    if (effective === "object") {
      if (isRecord(properties)) {
        out.properties = { ...properties, ...(isRecord(branch.properties) ? branch.properties : {}) };
      }
      if (Array.isArray(required)) {
        const own = Array.isArray(branch.required) ? branch.required : [];
        out.required = [...new Set([...required, ...own])];
      }
    }
    if (effective === "array" && branch.items === undefined && items !== undefined) out.items = items;
    return out;
  });
  return rest;
};

const sanitizeNode = (input: Record<string, unknown>): Record<string, unknown> => {
  const node = distributeIntoUnion(mergeAllOf(input));
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(node)) {
    if (!GEMINI_SCHEMA_FIELDS.has(key) || value === undefined || value === null) continue;
    if (key === "properties") {
      if (!isRecord(value)) continue;
      const props: Record<string, unknown> = {};
      for (const [name, child] of Object.entries(value)) {
        props[name] = isRecord(child) ? sanitizeNode(child) : {};
      }
      out.properties = props;
    } else if (key === "items") {
      // A tuple (`items: [...]`) has no Gemini form; its first element stands in.
      const item = Array.isArray(value) ? value[0] : value;
      if (isRecord(item)) out.items = sanitizeNode(item);
    } else if (key === "anyOf") {
      if (Array.isArray(value)) out.anyOf = value.filter(isRecord).map(sanitizeNode);
    } else if (key === "enum") {
      // Gemini enums are string-only; a non-string enum is dropped (the description stays).
      if (Array.isArray(value) && value.every((v): v is string => typeof v === "string")) {
        out.enum = value;
      }
    } else if (key === "required") {
      if (Array.isArray(value)) out.required = value.filter((r): r is string => typeof r === "string");
    } else {
      out[key] = value;
    }
  }

  if (out.anyOf === undefined && Array.isArray(node.oneOf)) {
    out.anyOf = node.oneOf.filter(isRecord).map(sanitizeNode);
  }
  if (out.enum === undefined && typeof node.const === "string") {
    out.enum = [node.const];
    if (out.type === undefined) out.type = "string";
  }
  if (out.type === "null") {
    delete out.type;
    out.nullable = true;
  }
  if (out.properties !== undefined && out.type === undefined && out.anyOf === undefined) {
    out.type = "object";
  }
  const required: unknown = out.required;
  if (Array.isArray(required)) {
    const defined = isRecord(out.properties) ? out.properties : {};
    const kept = required.filter((r): r is string => typeof r === "string" && r in defined);
    if (kept.length > 0) out.required = kept;
    else delete out.required;
  }
  return out;
};

/**
 * Reduce a (normalized) tool input schema to the keywords Gemini's
 * function-declaration `parameters` accepts. Pure: the input is not mutated.
 * Drops unsupported keywords (`propertyNames`, `patternProperties`, `$schema`,
 * `$ref`/`$defs`, `if`/`then`/`else`, `not`, `additionalProperties`, ...) at
 * every depth; keeps `type`, `required`, `enum`, `description` and the other
 * Schema fields; translates `oneOf`, `allOf`, string `const` and `type: "null"`.
 */
export const toGeminiParameterSchema = (schema: ToolJSONSchema): ToolJSONSchema =>
  sanitizeNode(schema) as ToolJSONSchema;
