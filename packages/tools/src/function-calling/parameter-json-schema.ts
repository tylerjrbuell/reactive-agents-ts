import type { ToolParameter } from "../types.js";

/**
 * The JSON types a `semantic: "file-content"` parameter accepts on the wire: a
 * string, or a JSON value the healing pipeline's value-shape stage serializes
 * to text (healing/value-shape-healer.ts). `null` is left out on purpose — a
 * null content stays a missing-parameter error.
 */
export const FILE_CONTENT_JSON_TYPES = ["string", "object", "array", "number", "boolean"] as const;

/** One `anyOf` branch of a widened `file-content` parameter. */
export type FileContentBranch =
  | { readonly type: "string" | "number" | "boolean" }
  | { readonly type: "object"; readonly properties: Readonly<Record<string, never>> }
  | { readonly type: "array"; readonly items: Readonly<Record<string, never>> };

/**
 * The wire `anyOf` for a `semantic: "file-content"` parameter: one branch per
 * {@link FILE_CONTENT_JSON_TYPES} entry, already in the form llm-provider's
 * `normalizeToolSchema` would produce (object branch has `properties`, array
 * branch has `items`). A JSON `type` array would be valid JSON Schema, but
 * every provider path rewrote it with a `tool-schema-repaired` warning; a
 * built-in must ship provider-valid as written.
 */
export const FILE_CONTENT_ANY_OF: readonly FileContentBranch[] = FILE_CONTENT_JSON_TYPES.map(
  (type): FileContentBranch =>
    type === "object"
      ? { type, properties: {} }
      : type === "array"
        ? { type, items: {} }
        : { type },
);

type ItemsSchema = NonNullable<ToolParameter["items"]>;

/**
 * Provider-neutral JSON schema for one tool parameter. Every shape this
 * returns passes llm-provider's `normalizeToolSchema` with zero repairs (pin:
 * tests/builtin-schema-normalizer.test.ts).
 */
export type ParameterJsonSchema = {
  /** Absent only for a `file-content` parameter, which uses {@link ParameterJsonSchema.anyOf}. */
  readonly type?: ToolParameter["type"];
  readonly anyOf?: readonly FileContentBranch[];
  readonly description: string;
  readonly enum?: readonly string[];
  /** Object parameter without `additionalProperties`: an open object, `{}`. */
  readonly properties?: Readonly<Record<string, never>>;
  readonly items?: ItemsSchema;
  readonly additionalProperties?: { readonly type: "string" | "number" | "boolean" };
  /** Other JSON Schema keywords, carried from a verbatim `ToolParameter.jsonSchema`. */
  readonly [keyword: string]: unknown;
};

/** Object items with no `properties` and no `additionalProperties` get `properties: {}`. */
const completeItems = (items: ItemsSchema): ItemsSchema =>
  items.type === "object" && items.properties === undefined && items.additionalProperties === undefined
    ? { ...items, properties: {} }
    : items;

/**
 * The ONE projection from a `ToolParameter` to its wire JSON schema. Every
 * path that hands tool parameters to a model goes through this, so a field
 * added to `ToolParameter` cannot silently drop on one path (drift pin:
 * tests/function-adapter.test.ts, "ToolParameter projection drift").
 *
 * - `type` — as declared; replaced by `anyOf: FILE_CONTENT_ANY_OF` when
 *   `semantic` is `"file-content"`.
 * - `items` — as declared; `{ type: "string" }` for an array without one
 *   (Gemini requires `items` on every array). Object items without a shape
 *   get `properties: {}`.
 * - `properties: {}` — for an object parameter without `additionalProperties`.
 * - `description`, `enum`, `additionalProperties` — carried when present.
 *
 * `name` and `required` belong to the parent object schema; `default` is
 * applied by the input validator and not sent to the model.
 *
 * A parameter with `jsonSchema` (MCP tools) is sent as that schema verbatim,
 * with its `description` replaced by `p.description`; nothing is derived.
 */
export function toParameterJsonSchema(p: ToolParameter): ParameterJsonSchema {
  if (p.jsonSchema) {
    const { description: _server, ...verbatim } = p.jsonSchema;
    return { ...verbatim, description: p.description };
  }
  const fileContent = p.semantic === "file-content";
  return {
    ...(fileContent ? { anyOf: FILE_CONTENT_ANY_OF } : { type: p.type }),
    description: p.description,
    ...(!fileContent && p.type === "object" && !p.additionalProperties ? { properties: {} } : {}),
    ...(p.type === "array" ? { items: completeItems(p.items ?? { type: "string" }) } : {}),
    ...(p.enum ? { enum: p.enum } : {}),
    ...(p.additionalProperties ? { additionalProperties: p.additionalProperties } : {}),
  };
}
